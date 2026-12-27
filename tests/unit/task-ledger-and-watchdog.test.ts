import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotSqliteStore } from '../../src/memory/sqlite-store.js';
import { TaskLedgerStore } from '../../src/memory/task-ledger-store.js';
import {
  WatchdogService,
  type WatchdogAlertEvent,
} from '../../src/scheduler/watchdog-service.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function makeTempDbPath(name = 'state.db'): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-ledger-wd-'));
  tempDirs.push(dir);
  return join(dir, name);
}

describe('TaskLedgerStore', () => {
  it('creates standard SQLite schema with required indexes (no FTS5)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const ledger = new TaskLedgerStore(db, 'alpha');
      ledger.initSchema(); // idempotent

      const indexes = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'task_runs'")
        .all() as Array<{ name: string }>;
      const indexNames = new Set(indexes.map((r) => r.name));
      expect(indexNames.has('idx_task_runs_status_started')).toBe(true);
      expect(indexNames.has('idx_task_runs_parent')).toBe(true);
      expect(indexNames.has('idx_task_runs_kind_started')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('supports full create -> update -> finish -> get -> list lifecycle', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const ledger = new TaskLedgerStore(db, 'bot-a');

      const created = ledger.createTask({
        kind: 'im_turn',
        title: 'Answer user question',
        sourceChannelId: 'fs-1',
        sourceChatId: 'oc_123',
        requestedModel: 'gemini-4-neon-high',
        sessionId: 'sess_1',
        startedAt: 1_000,
        createdAt: 1_000,
        updatedAt: 1_000,
      });
      expect(created.taskId).toMatch(/^task_/);
      expect(created.botId).toBe('bot-a');
      expect(created.status).toBe('running');
      expect(created.toolCallsCount).toBe(0);
      expect(created.finishedAt).toBeNull();

      const updated = ledger.updateTask(created.taskId, {
        actualModel: 'gemini-4-hydrogen-medium',
        fallbackReason: 'rate_limit',
        toolCallsCount: 3,
        summary: 'Working on it',
        errorMessage: 'transient retry',
        updatedAt: 2_500,
      });
      expect(updated?.actualModel).toBe('gemini-4-hydrogen-medium');
      expect(updated?.fallbackReason).toBe('rate_limit');
      expect(updated?.toolCallsCount).toBe(3);
      expect(updated?.errorMessage).toBe('transient retry');
      expect(updated?.updatedAt).toBe(2_500);

      // Explicitly clearing a nullable column with null works
      const cleared = ledger.updateTask(created.taskId, {
        errorMessage: null,
        updatedAt: 2_600,
      });
      expect(cleared?.errorMessage).toBeNull();

      const finished = ledger.finishTask(created.taskId, {
        status: 'succeeded',
        toolCallsCount: 4,
        summary: 'Completed reply',
        finishedAt: 5_000,
      });
      expect(finished?.status).toBe('succeeded');
      expect(finished?.finishedAt).toBe(5_000);
      expect(finished?.durationMs).toBe(4_000);
      expect(finished?.toolCallsCount).toBe(4);
      expect(finished?.summary).toBe('Completed reply');

      expect(ledger.finishTask('does-not-exist', { status: 'failed' })).toBeNull();
      expect(ledger.updateTask('does-not-exist', { summary: 'x' })).toBeNull();
      expect(ledger.getTask('does-not-exist')).toBeNull();

      // Explicit durationMs overrides computed delta
      const child = ledger.createTask({
        taskId: 'child_1',
        kind: 'delegation',
        parentTaskId: created.taskId,
        targetBotId: 'bot-b',
        status: 'queued',
        startedAt: 6_000,
        createdAt: 6_000,
        updatedAt: 6_000,
      });
      const childDone = ledger.finishTask(child.taskId, {
        status: 'failed',
        durationMs: 777,
        errorMessage: 'target timeout',
        finishedAt: 10_000,
      });
      expect(childDone?.durationMs).toBe(777);
      expect(childDone?.errorMessage).toBe('target timeout');

      // Filters
      const webhookTask = ledger.createTask({
        taskId: 'wh_1',
        kind: 'webhook',
        status: 'running',
        startedAt: 11_000,
      });
      expect(ledger.listTasks({ activeOnly: true }).map((t) => t.taskId)).toEqual([
        webhookTask.taskId,
      ]);
      expect(ledger.listTasks({ kind: 'delegation' }).map((t) => t.taskId)).toEqual(['child_1']);
      expect(ledger.listTasks({ parentTaskId: created.taskId }).map((t) => t.taskId)).toEqual([
        'child_1',
      ]);
      expect(ledger.listTasks({ status: ['succeeded', 'failed'] }).map((t) => t.taskId)).toEqual([
        'child_1',
        created.taskId,
      ]);
      expect(ledger.listTasks({ status: 'succeeded', activeOnly: true })).toEqual([]);
      expect(ledger.listTasks({ status: [] })).toEqual([]);
      expect(ledger.listTasks({ limit: 0 })).toEqual([]);
      expect(ledger.listTasks({ limit: 2 })).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('marks queued/running tasks interrupted on boot and isolates bots sharing a DB', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const botA = new TaskLedgerStore(db, 'bot-a');
      const botB = new TaskLedgerStore(db, 'bot-b');

      botA.createTask({ taskId: 'a_queued', kind: 'cron', status: 'queued', startedAt: 1_000 });
      botA.createTask({
        taskId: 'a_running',
        kind: 'im_turn',
        status: 'running',
        startedAt: 2_000,
        errorMessage: 'prior note',
      });
      botA.createTask({ taskId: 'a_ok', kind: 'im_turn', status: 'succeeded', startedAt: 500 });
      botB.createTask({ taskId: 'b_running', kind: 'webhook', status: 'running', startedAt: 1_500 });

      const count = botA.markRunningTasksInterrupted('gateway restarted', 5_000);
      expect(count).toBe(2);

      const q = botA.getTask('a_queued')!;
      expect(q.status).toBe('interrupted');
      expect(q.finishedAt).toBe(5_000);
      expect(q.durationMs).toBe(4_000);
      expect(q.errorMessage).toBe('gateway restarted');

      const r = botA.getTask('a_running')!;
      expect(r.status).toBe('interrupted');
      expect(r.durationMs).toBe(3_000);
      expect(r.errorMessage).toBe('prior note');

      expect(botA.getTask('a_ok')?.status).toBe('succeeded');
      // bot-b untouched and isolated across get/update/finish
      expect(botA.getTask('b_running')).toBeNull();
      expect(botA.updateTask('b_running', { summary: 'nope' })).toBeNull();
      expect(botA.finishTask('b_running', { status: 'cancelled' })).toBeNull();
      expect(botB.getTask('b_running')?.status).toBe('running');
      // second call is idempotent
      expect(botA.markRunningTasksInterrupted('again', 6_000)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('prunes old terminal records while preserving active tasks and keepMin history', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const ledger = new TaskLedgerStore(db, 'bot-p');
      const dayMs = 86_400_000;
      const nowMs = 100 * dayMs;

      // Active task from long ago -> must NEVER be pruned
      ledger.createTask({
        taskId: 'active_old',
        kind: 'im_turn',
        status: 'running',
        startedAt: nowMs - 90 * dayMs,
      });

      // 5 old terminal tasks (40-44 days old)
      for (let i = 0; i < 5; i++) {
        const ts = nowMs - (44 - i) * dayMs;
        ledger.createTask({
          taskId: `old_${i}`,
          kind: 'cron',
          status: 'succeeded',
          startedAt: ts,
          finishedAt: ts + 1_000,
        });
      }

      // 1 recent terminal task (1 day old)
      ledger.createTask({
        taskId: 'recent_1',
        kind: 'webhook',
        status: 'failed',
        startedAt: nowMs - dayMs,
        finishedAt: nowMs - dayMs + 500,
      });

      // Keep at least 3 terminal records -> recent_1 + old_4 + old_3 survive; old_0..old_2 deleted
      const deleted = ledger.pruneOldTasks(30, 3, nowMs);
      expect(deleted).toBe(3);

      const remainingIds = ledger.listTasks({ limit: 20 }).map((t) => t.taskId);
      expect(remainingIds).toContain('active_old');
      expect(remainingIds).toContain('recent_1');
      expect(remainingIds).toContain('old_4');
      expect(remainingIds).toContain('old_3');
      expect(remainingIds).not.toContain('old_0');
      expect(remainingIds).not.toContain('old_1');
      expect(remainingIds).not.toContain('old_2');
    } finally {
      db.close();
    }
  });
});

describe('BotSqliteStore task ledger wiring & cron execution_mode migration', () => {
  it('exposes taskLedger and forwarding methods on BotSqliteStore', () => {
    const dbPath = makeTempDbPath();
    const store = new BotSqliteStore(dbPath, 'wired-bot');
    try {
      expect(store.taskLedger.botId).toBe('wired-bot');

      const created = store.createTaskRun({
        kind: 'cron',
        title: 'Daily digest',
        requestedModel: 'gemini-4-neon-medium',
      });
      expect(store.getTaskRun(created.taskId)?.title).toBe('Daily digest');

      store.updateTaskRun(created.taskId, { toolCallsCount: 2 });
      expect(store.listTaskRuns({ activeOnly: true })).toHaveLength(1);

      const finished = store.finishTaskRun(created.taskId, {
        status: 'succeeded',
        summary: 'Sent digest',
      });
      expect(finished?.status).toBe('succeeded');
      expect(store.listTaskRuns({ activeOnly: true })).toHaveLength(0);

      store.createTaskRun({ kind: 'im_turn', status: 'running' });
      expect(store.markRunningTasksInterrupted('shutdown')).toBe(1);
    } finally {
      store.close();
    }
  });

  it('migrates legacy cron_jobs table cleanly with execution_mode defaulting to acp', () => {
    const dbPath = makeTempDbPath('legacy.db');
    const legacy = new DatabaseSync(dbPath);
    // Simulate a pre-v0.3 cron_jobs schema missing preflight_cmd, silent_token, and execution_mode
    legacy.exec(`
      CREATE TABLE cron_jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        schedule TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'auto',
        job_type TEXT NOT NULL DEFAULT 'prompt',
        prompt TEXT NOT NULL DEFAULT '',
        model TEXT,
        channel_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        thread_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at INTEGER,
        last_status TEXT,
        last_error TEXT,
        last_summary TEXT,
        next_run_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO cron_jobs (
        id, name, schedule, timezone, job_type, prompt, channel_id, chat_id, chat_type, enabled, created_at, updated_at
      ) VALUES (
        'legacy_1', 'Legacy Job', '0 9 * * *', 'UTC', 'prompt', 'Say hi', 'fs-1', 'oc_1', 'p2p', 1, 1000, 1000
      );
    `);
    legacy.close();

    const store = new BotSqliteStore(dbPath, 'legacy-bot');
    try {
      const existing = store.getCronJob('legacy_1');
      expect(existing).not.toBeNull();
      expect(existing?.executionMode).toBe('acp');

      const headless = store.createCronJob({
        name: 'Headless Job',
        schedule: '0 10 * * *',
        jobType: 'prompt',
        executionMode: 'headless',
        prompt: 'Run headless check',
        channelId: 'fs-1',
        chatId: 'oc_1',
      });
      expect(headless.executionMode).toBe('headless');

      const toggled = store.updateCronJob(existing!.id, { executionMode: 'headless' });
      expect(toggled?.executionMode).toBe('headless');
      expect(store.getCronJob('legacy_1')?.executionMode).toBe('headless');
    } finally {
      store.close();
    }
  });

  it('derives a safe fallback botId when omitted', () => {
    const db = new BotSqliteStore(':memory:');
    try {
      expect(db.taskLedger.botId).toBe('default');
    } finally {
      db.close();
    }

    const dir = mkdtempSync(join(tmpdir(), 'agy-bot-name-'));
    tempDirs.push(dir);
    const botDir = join(dir, 'my-bot');
    const store = new BotSqliteStore(join(botDir, 'state.db'));
    try {
      expect(store.taskLedger.botId).toBe('my-bot');
    } finally {
      store.close();
    }
  });
});

describe('WatchdogService', () => {
  it('flags sustained channel disconnects, deduplicates within cooldown, repeats after cooldown, and resolves on recovery', async () => {
    let nowMs = 1_000_000;
    const onEvent: WatchdogAlertEvent[] = [];
    const onAlert: WatchdogAlertEvent[] = [];
    const logs: Array<{ level: string; message: string }> = [];

    const wd = new WatchdogService({
      channelDisconnectThresholdSeconds: 300,
      alertCooldownSeconds: 900,
      now: () => nowMs,
      onEvent: (ev) => {
        onEvent.push(ev);
      },
      onAlert: (ev) => {
        onAlert.push(ev);
      },
      onLog: (level, message) => {
        logs.push({ level, message });
      },
    });

    // t = 0: channel drops -> below threshold
    const r1 = await wd.runOnce({
      channels: [{ botId: 'bot-1', channelId: 'fs-1', channelType: 'feishu', connected: false }],
    });
    expect(r1.findings).toHaveLength(0);
    expect(r1.events).toHaveLength(0);

    // t = 299s: still below threshold
    nowMs += 299_000;
    const r2 = await wd.runOnce({
      channels: [{ botId: 'bot-1', channelId: 'fs-1', channelType: 'feishu', connected: false }],
    });
    expect(r2.findings).toHaveLength(0);

    // t = 300s: crosses threshold -> triggered alert!
    nowMs += 1_000;
    const r3 = await wd.runOnce({
      channels: [
        {
          botId: 'bot-1',
          channelId: 'fs-1',
          channelType: 'feishu',
          connected: false,
          lastError: 'ws closed',
        },
      ],
    });
    expect(r3.findings).toHaveLength(1);
    expect(r3.findings[0].category).toBe('channel_disconnect');
    expect(r3.events).toHaveLength(1);
    expect(r3.events[0].type).toBe('triggered');
    expect(r3.events[0].repeated).toBe(false);
    expect(r3.findings[0].message).toContain('ws closed');

    // t = 600s: still down, inside 900s cooldown -> suppressed
    nowMs += 300_000;
    const r4 = await wd.runOnce({
      channels: [{ botId: 'bot-1', channelId: 'fs-1', channelType: 'feishu', connected: false }],
    });
    expect(r4.findings).toHaveLength(1);
    expect(r4.events).toHaveLength(0);

    // t = 1200s (900s after first alert): cooldown expired -> repeated trigger
    nowMs += 600_000;
    const r5 = await wd.runOnce({
      channels: [{ botId: 'bot-1', channelId: 'fs-1', channelType: 'feishu', connected: false }],
    });
    expect(r5.events).toHaveLength(1);
    expect(r5.events[0].type).toBe('triggered');
    expect(r5.events[0].repeated).toBe(true);

    // t = 1260s: channel reconnects -> resolved notice emitted!
    nowMs += 60_000;
    const r6 = await wd.runOnce({
      channels: [{ botId: 'bot-1', channelId: 'fs-1', channelType: 'feishu', connected: true }],
    });
    expect(r6.findings).toHaveLength(0);
    expect(r6.events).toHaveLength(1);
    expect(r6.events[0].type).toBe('resolved');

    expect(onEvent).toHaveLength(3);
    expect(onAlert).toHaveLength(3);
    expect(logs.length).toBeGreaterThanOrEqual(3);
    expect(wd.getStatus().activeFindings).toHaveLength(0);
    expect(wd.getStatus().alertHistory).toHaveLength(3);
    expect(wd.getStatus().lastCheckAt).toBe(nowMs);
  });

  it('detects ACP crash loops and repeated auth failures, and recovers cleanly', async () => {
    let nowMs = 5_000_000;
    const wd = new WatchdogService({
      crashLoopThreshold: 3,
      crashLoopWindowSeconds: 300,
      authFailureThreshold: 3,
      now: () => nowMs,
    });

    const r1 = await wd.runOnce({
      bots: [
        { botId: 'ok-bot', crashesInWindow: 2, inCooldown: false },
        { botId: 'crash-bot', crashesInWindow: 3, inCooldown: false, lastError: 'SIGABRT' },
        { botId: 'cool-bot', crashesInWindow: 1, inCooldown: true },
      ],
      authSignals: [
        { botId: 'ok-bot', source: 'feishu', failureCount: 2 },
        { botId: 'auth-bot', source: 'acp', failureCount: 4, lastError: '401 Unauthorized' },
      ],
    });

    const categories = r1.findings.map((f) => f.fingerprint).sort();
    expect(categories).toEqual([
      'acp_crash_loop:cool-bot',
      'acp_crash_loop:crash-bot',
      'auth_failure:auth-bot:acp',
    ]);
    expect(r1.events).toHaveLength(3);

    nowMs += 60_000;
    const r2 = await wd.runOnce({
      bots: [
        { botId: 'ok-bot', crashesInWindow: 0, inCooldown: false },
        { botId: 'crash-bot', crashesInWindow: 0, inCooldown: false },
        { botId: 'cool-bot', crashesInWindow: 0, inCooldown: false },
      ],
      authSignals: [{ botId: 'auth-bot', source: 'acp', failureCount: 0 }],
    });
    expect(r2.findings).toHaveLength(0);
    expect(r2.events).toHaveLength(3);
    expect(r2.events.every((e) => e.type === 'resolved')).toBe(true);
  });

  it('probes Hindsight endpoints fail-open and flags sustained outages only after threshold', async () => {
    let nowMs = 10_000_000;
    let mode: 'fail' | 'http500' | 'ok' = 'fail';
    const seenRequests: Array<{ url: string; auth?: string }> = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenRequests.push({ url, auth: headers.get('authorization') ?? undefined });
      if (mode === 'fail') {
        throw new Error('ECONNREFUSED');
      }
      if (mode === 'http500') {
        return new Response('down', { status: 503 });
      }
      return new Response('ok', { status: 200 });
    };

    const wd = new WatchdogService({
      hindsightOutageThresholdSeconds: 120,
      now: () => nowMs,
      fetchImpl: fakeFetch,
      getHindsightEndpoints: () => [
        { botId: 'mem-bot', url: 'https://hs.example.com/', apiKey: 'secret-tok', enabled: true },
        { botId: 'off-bot', url: 'https://disabled.example.com', enabled: false },
      ],
    });

    // t = 0: initial failure recorded, no alert yet
    const r1 = await wd.runOnce();
    expect(r1.findings).toHaveLength(0);
    expect(seenRequests).toEqual([
      { url: 'https://hs.example.com/health', auth: 'Bearer secret-tok' },
    ]);

    // t = 120s: still failing (HTTP 503) -> sustained outage flagged
    nowMs += 120_000;
    mode = 'http500';
    const r2 = await wd.runOnce();
    expect(r2.findings).toHaveLength(1);
    expect(r2.findings[0].category).toBe('hindsight_outage');
    expect(r2.findings[0].severity).toBe('warning');
    expect(r2.events).toHaveLength(1);
    expect(r2.events[0].type).toBe('triggered');

    // t = 180s: recovers -> resolved notice emitted
    nowMs += 60_000;
    mode = 'ok';
    const r3 = await wd.runOnce();
    expect(r3.findings).toHaveLength(0);
    expect(r3.events).toHaveLength(1);
    expect(r3.events[0].type).toBe('resolved');
  });

  it('swallows probe/hook failures safely and supports unref timer start/stop', async () => {
    const logs: string[] = [];
    const wd = new WatchdogService({
      checkIntervalSeconds: 60,
      getChannels: async () => {
        throw new Error('channel probe boom');
      },
      getBotCrashStats: () => [{ botId: 'b1', crashesInWindow: 5, inCooldown: true }],
      onEvent: () => {
        throw new Error('onEvent boom');
      },
      onAlert: () => {
        throw new Error('onAlert boom');
      },
      onLog: (_level, msg) => logs.push(msg),
    });

    const res = await wd.runOnce();
    expect(res.findings).toHaveLength(1);
    expect(logs.some((m) => m.includes('channel probe boom'))).toBe(true);
    expect(logs.some((m) => m.includes('onEvent boom'))).toBe(true);
    expect(logs.some((m) => m.includes('onAlert boom'))).toBe(true);

    wd.start();
    wd.start(); // idempotent
    expect(wd.getStatus().running).toBe(true);
    wd.stop();
    wd.stop(); // idempotent
    expect(wd.getStatus().running).toBe(false);

    const disabled = new WatchdogService({ enabled: false });
    disabled.start();
    expect(disabled.getStatus().running).toBe(false);
    expect((await disabled.runOnce()).findings).toEqual([]);
  });

  it('does not emit false resolved alerts or clear active findings when a probe throws or omits a category', async () => {
    let nowMs = 2_000_000;
    let shouldThrow = false;
    let connected = false;
    const events: WatchdogAlertEvent[] = [];

    const wd = new WatchdogService({
      channelDisconnectThresholdSeconds: 300,
      alertCooldownSeconds: 900,
      now: () => nowMs,
      getChannels: async () => {
        if (shouldThrow) {
          throw new Error('temporary probe error');
        }
        return [
          {
            botId: 'bot-1',
            channelId: 'fs-1',
            connected,
            disconnectedSince: 2_000_000,
          },
        ];
      },
      onEvent: (ev) => {
        events.push(ev);
      },
    });

    // t = 300s -> alert triggered
    nowMs = 2_300_000;
    const r1 = await wd.runOnce();
    expect(r1.findings).toHaveLength(1);
    expect(r1.events).toHaveLength(1);
    expect(r1.events[0].type).toBe('triggered');

    // t = 1500s (past cooldown) -> probe throws: must NOT resolve and must NOT re-trigger
    nowMs = 3_500_000;
    shouldThrow = true;
    const r2 = await wd.runOnce();
    expect(r2.findings).toHaveLength(1);
    expect(r2.events).toHaveLength(0);
    expect(wd.getStatus().activeFindings).toHaveLength(1);

    // Omitting channels on override runOnce also preserves active findings without resolving
    const r3 = await wd.runOnce({ bots: [] });
    expect(r3.findings).toHaveLength(1);
    expect(r3.events).toHaveLength(0);

    // Probe recovers AND channel is back -> now emits resolved!
    nowMs = 3_560_000;
    shouldThrow = false;
    connected = true;
    const r4 = await wd.runOnce();
    expect(r4.findings).toHaveLength(0);
    expect(r4.events).toHaveLength(1);
    expect(r4.events[0].type).toBe('resolved');
    expect(events.map((e) => e.type)).toEqual(['triggered', 'resolved']);
  });
});
