import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlPlaneServer } from '../../src/api/control-server.js';
import { DEFAULT_CONSOLE_TABS, renderDashboardHtml } from '../../src/api/dashboard-html.js';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { buildCli } from '../../src/cli/index.js';
import {
  requestControlPlaneDrain,
  safeRestartBackgroundService,
} from '../../src/cli/service.js';
import { getHomePaths } from '../../src/config/paths.js';
import { initHomeStorage, loadGlobalConfig, writeJsonAtomic } from '../../src/config/store.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { BotSqliteStore } from '../../src/memory/sqlite-store.js';
import { BotRuntimePool } from '../../src/runtime/bot-runtime-pool.js';
import { GatewayDrainer } from '../../src/runtime/gateway-drainer.js';
import { SchedulerService } from '../../src/scheduler/cron-service.js';
import { WatchdogService } from '../../src/scheduler/watchdog-service.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-v03-ccc-'));
  tempDirs.push(dir);
  const cfg = initHomeStorage(dir);
  cfg.controlPlane.port = 0;
  cfg.controlPlane.token = 'v03-control-console-cli-token-123456';
  writeJsonAtomic(getHomePaths(dir).configFile, cfg);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Control Plane API v0.3', () => {
  it('enforces fail-closed Bearer auth on all new v0.3 endpoints', async () => {
    const home = createTempHome();
    new BotRegistry(home).createBot({ id: 'alpha', name: 'Alpha' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;

    try {
      const checks: Array<[string, string]> = [
        ['GET', '/api/v1/bots/alpha/tasks'],
        ['POST', '/api/v1/bots/alpha/tasks/task_1/cancel'],
        ['GET', '/api/v1/watchdog'],
        ['POST', '/api/v1/drain'],
      ];
      for (const [method, path] of checks) {
        const resNoAuth = await fetch(`${base}${path}`, { method });
        expect(resNoAuth.status, `${method} ${path} without auth`).toBe(401);

        const resBadAuth = await fetch(`${base}${path}`, {
          method,
          headers: { authorization: 'Bearer wrong-token' },
        });
        expect(resBadAuth.status, `${method} ${path} with bad auth`).toBe(401);
      }
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('supports task listing, filtering, cancelling, watchdog status, drain+shutdown, and PATCH fallback/routing validation', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'alpha', name: 'Alpha' });

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const scheduler = new SchedulerService({ customHome: home, sessionStore, channelManager });
    const runtimePool = new BotRuntimePool({ customHome: home });
    const drainer = new GatewayDrainer();
    const watchdogService = new WatchdogService({
      enabled: true,
      channelDisconnectThresholdSeconds: 0,
      getChannels: () => [
        {
          botId: 'alpha',
          channelId: 'feishu-1',
          channelType: 'feishu',
          connected: false,
          state: 'disconnected',
          disconnectedSince: Date.now() - 10_000,
          lastError: 'socket reset',
        },
      ],
    });
    await watchdogService.runOnce();

    const store = sessionStore.getStore('alpha');
    const tIm = store.createTaskRun({
      taskId: 't_im_1',
      kind: 'im_turn',
      status: 'running',
      title: 'Answer user question',
      requestedModel: 'gemini-4-neon',
      actualModel: 'gemini-helium',
      fallbackReason: 'rate_limit',
    });
    store.createTaskRun({
      taskId: 't_cron_1',
      kind: 'cron',
      status: 'queued',
      title: 'Daily digest',
      requestedModel: 'gemini-helium',
    });
    store.createTaskRun({
      taskId: 't_wh_1',
      kind: 'webhook',
      status: 'succeeded',
      title: 'GitHub PR hook',
      durationMs: 2400,
      summary: 'Posted summary',
    });

    const cancelHook = vi.fn(async (_botId: string, taskId: string) => taskId === tIm.taskId);
    const shutdownHook = vi.fn();
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      scheduler,
      runtimePool,
      drainer,
      watchdogService,
      onCancelTask: cancelHook,
      onDrainShutdown: shutdownHook,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    const headers = {
      authorization: `Bearer ${cfg.controlPlane.token}`,
      'content-type': 'application/json',
    };

    try {
      // 1. Extended /api/v1/status
      const statusRes = await fetch(`${base}/api/v1/status`, { headers });
      expect(statusRes.status).toBe(200);
      const statusData = (await statusRes.json()) as {
        bots: Array<{ id: string }>;
        drainState: string;
        activeTasksCount: number;
        pool: unknown[];
        watchdog: { activeFindingsCount: number; enabled: boolean };
      };
      expect(statusData.bots).toHaveLength(1);
      expect(statusData.drainState).toBe('running');
      expect(statusData.activeTasksCount).toBe(2);
      expect(Array.isArray(statusData.pool)).toBe(true);
      expect(statusData.watchdog.enabled).toBe(true);
      expect(statusData.watchdog.activeFindingsCount).toBe(1);

      // 2. GET /api/v1/watchdog
      const wdRes = await fetch(`${base}/api/v1/watchdog`, { headers });
      expect(wdRes.status).toBe(200);
      const wdData = (await wdRes.json()) as {
        watchdog: { activeFindings: Array<{ category: string }> };
        pool: unknown[];
        drainState: string;
        activeDrainTasks: string[];
      };
      expect(wdData.watchdog.activeFindings[0].category).toBe('channel_disconnect');
      expect(wdData.drainState).toBe('running');
      expect(wdData.activeDrainTasks).toEqual([]);

      // 3. GET /api/v1/bots/:id/tasks with filters
      const activeRes = await fetch(`${base}/api/v1/bots/alpha/tasks?activeOnly=true`, { headers });
      const activeData = (await activeRes.json()) as { tasks: Array<{ taskId: string }> };
      expect(activeData.tasks.map((t) => t.taskId).sort()).toEqual(['t_cron_1', 't_im_1']);

      const cronRes = await fetch(`${base}/api/v1/bots/alpha/tasks?kind=cron`, { headers });
      const cronData = (await cronRes.json()) as { tasks: Array<{ taskId: string }> };
      expect(cronData.tasks.map((t) => t.taskId)).toEqual(['t_cron_1']);

      const badKindRes = await fetch(`${base}/api/v1/bots/alpha/tasks?kind=bogus`, { headers });
      expect(badKindRes.status).toBe(400);

      const badBotRes = await fetch(`${base}/api/v1/bots/nonexistent/tasks`, { headers });
      expect(badBotRes.status).toBe(404);

      // 4. Cancel active task via onCancelTask hook
      const cancelActiveRes = await fetch(`${base}/api/v1/bots/alpha/tasks/t_im_1/cancel`, {
        method: 'POST',
        headers,
      });
      expect(cancelActiveRes.status).toBe(200);
      const cancelActiveData = (await cancelActiveRes.json()) as {
        ok: boolean;
        cancelled: boolean;
      };
      expect(cancelActiveData.ok).toBe(true);
      expect(cancelActiveData.cancelled).toBe(true);
      expect(cancelHook).toHaveBeenCalledWith('alpha', 't_im_1');

      // 5. Cancel queued task via TaskLedgerStore fallback
      const cancelLedgerRes = await fetch(`${base}/api/v1/bots/alpha/tasks/t_cron_1/cancel`, {
        method: 'POST',
        headers,
      });
      expect(cancelLedgerRes.status).toBe(200);
      const cancelLedgerData = (await cancelLedgerRes.json()) as {
        ok: boolean;
        cancelled: boolean;
        task: { status: string; errorMessage: string };
      };
      expect(cancelLedgerData.ok).toBe(true);
      expect(cancelLedgerData.cancelled).toBe(true);
      expect(cancelLedgerData.task.status).toBe('cancelled');

      // Already-terminal task returns ok:true, cancelled:false
      const cancelDoneRes = await fetch(`${base}/api/v1/bots/alpha/tasks/t_wh_1/cancel`, {
        method: 'POST',
        headers,
      });
      expect(cancelDoneRes.status).toBe(200);
      const cancelDoneData = (await cancelDoneRes.json()) as {
        ok: boolean;
        cancelled: boolean;
      };
      expect(cancelDoneData.ok).toBe(true);
      expect(cancelDoneData.cancelled).toBe(false);

      // Missing task returns 404
      const cancelMissingRes = await fetch(`${base}/api/v1/bots/alpha/tasks/missing_id/cancel`, {
        method: 'POST',
        headers,
      });
      expect(cancelMissingRes.status).toBe(404);

      // 6. PATCH /api/v1/bots/:id deep-merges runtime fallback/routing & delegation
      const patchRes = await fetch(`${base}/api/v1/bots/alpha`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          runtime: {
            defaultModel: 'gemini-4-neon',
            idleTimeoutMs: 600_000,
            fallbackModels: ['gemini-helium', 'gemini-4-neon-low'],
            autoFallback: { enabled: true, onQuotaBelowPct: 12 },
            entrypointModels: {
              chat: 'gemini-4-neon',
              cron: 'gemini-helium',
              webhook: 'gemini-helium',
            },
          },
          delegation: {
            enabled: true,
            allowedTargets: ['beta'],
            maxDepth: 3,
          },
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        bot: {
          runtime: {
            defaultModel: string;
            idleTimeoutMs: number;
            fallbackModels: string[];
            autoFallback: { enabled: boolean; onQuotaBelowPct: number; notifyOnFallback: boolean };
            entrypointModels: { chat?: string; cron?: string; webhook?: string };
          };
          delegation: { enabled: boolean; allowedTargets: string[]; maxDepth: number };
        };
      };
      expect(patched.bot.runtime.defaultModel).toBe('gemini-4-neon');
      expect(patched.bot.runtime.idleTimeoutMs).toBe(600_000);
      expect(patched.bot.runtime.fallbackModels).toEqual(['gemini-helium', 'gemini-4-neon-low']);
      expect(patched.bot.runtime.autoFallback.enabled).toBe(true);
      expect(patched.bot.runtime.autoFallback.onQuotaBelowPct).toBe(12);
      expect(patched.bot.runtime.autoFallback.notifyOnFallback).toBe(true);
      expect(patched.bot.runtime.entrypointModels.cron).toBe('gemini-helium');
      expect(patched.bot.delegation.enabled).toBe(true);
      expect(patched.bot.delegation.allowedTargets).toEqual(['beta']);
      expect(patched.bot.delegation.maxDepth).toBe(3);

      // Deep merge preserves existing entrypointModels & clears null field cleanly
      const patchClearRes = await fetch(`${base}/api/v1/bots/alpha`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          runtime: {
            autoFallback: { notifyOnFallback: false },
            entrypointModels: { cron: null },
          },
        }),
      });
      expect(patchClearRes.status).toBe(200);
      const patchedClear = (await patchClearRes.json()) as {
        bot: {
          runtime: {
            autoFallback: { enabled: boolean; notifyOnFallback: boolean };
            entrypointModels: { chat?: string; cron?: string; webhook?: string };
          };
        };
      };
      expect(patchedClear.bot.runtime.autoFallback.enabled).toBe(true);
      expect(patchedClear.bot.runtime.autoFallback.notifyOnFallback).toBe(false);
      expect(patchedClear.bot.runtime.entrypointModels.chat).toBe('gemini-4-neon');
      expect(patchedClear.bot.runtime.entrypointModels.cron).toBeUndefined();

      // Invalid schema returns 400
      const badPatchRes = await fetch(`${base}/api/v1/bots/alpha`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          runtime: {
            idleTimeoutMs: -10,
            autoFallback: { onQuotaBelowPct: 999 },
          },
        }),
      });
      expect(badPatchRes.status).toBe(400);

      // 7. POST /api/v1/drain rejects invalid timeout, drains cleanly, and schedules shutdown after response
      const badDrainRes = await fetch(`${base}/api/v1/drain`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ timeoutMs: -5 }),
      });
      expect(badDrainRes.status).toBe(400);

      const drainRes = await fetch(`${base}/api/v1/drain`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ timeoutMs: 2000, shutdown: true }),
      });
      expect(drainRes.status).toBe(200);
      const drainData = (await drainRes.json()) as {
        ok: boolean;
        drained: boolean;
        remaining: string[];
        state: string;
      };
      expect(drainData.ok).toBe(true);
      expect(drainData.drained).toBe(true);
      expect(drainData.remaining).toEqual([]);
      expect(drainData.state).toBe('draining');
      expect(shutdownHook).not.toHaveBeenCalled();

      await new Promise((r) => setTimeout(r, 90));
      expect(shutdownHook).toHaveBeenCalledTimes(1);
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });
});

describe('Web Console v0.3 UI rendering', () => {
  it('renders Tasks tab, Fallback/Routing editor, Watchdog popover, Safe Drain modal, and valid inline JS', () => {
    const html = renderDashboardHtml();
    expect(DEFAULT_CONSOLE_TABS.some((t) => t.id === 'tasks')).toBe(true);
    expect(html).toContain('data-tab="tasks"');
    expect(html).toContain('<section id="tab-tasks" class="hidden">');
    expect(html).toContain('id="tasks-list"');
    expect(html).toContain('id="tasks-kind-select"');
    expect(html).toContain('id="tasks-active-chips"');

    // Model fallback & entrypoint routing editor
    expect(html).toContain('id="fb-models"');
    expect(html).toContain('id="fb-auto-enabled"');
    expect(html).toContain('id="fb-quota-pct"');
    expect(html).toContain('id="fb-notify"');
    expect(html).toContain('id="cfg-idle-timeout-min"');
    expect(html).toContain('id="rt-chat-model"');
    expect(html).toContain('id="rt-cron-model"');
    expect(html).toContain('id="rt-webhook-model"');
    expect(html).toContain('id="rt-delegation-model"');
    expect(html).toContain('id="save-routing-btn"');

    // Watchdog pill & popover + Safe Drain modal
    expect(html).toContain('id="watchdog-pill"');
    expect(html).toContain('id="watchdog-popover"');
    expect(html).toContain('id="safe-drain-btn"');
    expect(html).toContain('id="drain-modal"');
    expect(html).toContain('id="drain-modal-confirm"');
    expect(html).toContain('/api/v1/watchdog');
    expect(html).toContain('/api/v1/drain');

    // Must preserve strict Header-auth SSE and compile inline JS cleanly
    expect(html).not.toContain('EventSource(');
    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(match).toBeTruthy();
    expect(() => new Function(match![1])).not.toThrow();
    expect(() => new vm.Script(match![1], { filename: 'console-v03.js' })).not.toThrow();
  });
});

describe('CLI v0.3 commands & safe-restart flow', () => {
  it('supports bot set fallback/routing options, cron/hook --exec-mode headless, and offline tasks list/show/cancel', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    // Point to an unused port so tasks cancel exercises offline SQLite fallback deterministically
    cfg.controlPlane.enabled = false;
    writeJsonAtomic(getHomePaths(home).configFile, cfg);

    new BotRegistry(home).createBot({ id: 'ops', name: 'Ops Bot' });

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args) => {
      logs.push(args.map(String).join(' '));
    });

    const runCli = async (...args: string[]) => {
      const program = buildCli();
      program.exitOverride();
      await program.parseAsync(['node', 'agy-bot', '--home', home, ...args]);
    };

    await runCli(
      'bot',
      'set',
      'ops',
      '--fallback-models',
      'gemini-helium, gemini-4-neon-low',
      '--auto-fallback',
      'on',
      '--fallback-quota-pct',
      '15',
      '--chat-model',
      'gemini-4-neon',
      '--cron-model',
      'gemini-helium',
      '--webhook-model',
      'gemini-helium',
      '--delegation-model',
      'gemini-4-neon-high',
      '--idle-timeout-min',
      '12',
    );
    const updatedBot = new BotRegistry(home).getBot('ops');
    expect(updatedBot.runtime.fallbackModels).toEqual(['gemini-helium', 'gemini-4-neon-low']);
    expect(updatedBot.runtime.autoFallback.enabled).toBe(true);
    expect(updatedBot.runtime.autoFallback.onQuotaBelowPct).toBe(15);
    expect(updatedBot.runtime.idleTimeoutMs).toBe(12 * 60_000);
    expect(updatedBot.runtime.entrypointModels).toEqual({
      chat: 'gemini-4-neon',
      cron: 'gemini-helium',
      webhook: 'gemini-helium',
      delegation: 'gemini-4-neon-high',
    });

    await runCli(
      'cron',
      'add',
      'ops',
      '--schedule',
      '0 9 * * *',
      '--prompt',
      'Status check',
      '--exec-mode',
      'headless',
    );
    await runCli(
      'hook',
      'add',
      'ops',
      'ci-alert',
      '--exec-mode',
      'headless',
      '--secret',
      'env:MY_CI_SECRET',
    );
    const botAfterHook = new BotRegistry(home).getBot('ops');
    expect(botAfterHook.webhooks.find((w) => w.id === 'ci-alert')?.executionMode).toBe('headless');

    const store = BotSqliteStore.forBot('ops', home);
    try {
      const jobs = store.listCronJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0].executionMode).toBe('headless');

      store.createTaskRun({
        taskId: 'cli_t1',
        kind: 'im_turn',
        status: 'running',
        title: 'Running CLI task',
      });
    } finally {
      store.close();
    }

    await runCli('tasks', 'list', 'ops', '--active', '--kind', 'im_turn');
    expect(logs.some((l) => l.includes('cli_t1'))).toBe(true);

    logs.length = 0;
    await runCli('tasks', 'show', 'ops', 'cli_t1');
    expect(logs.join('\n')).toContain('"taskId": "cli_t1"');

    logs.length = 0;
    await runCli('tasks', 'cancel', 'ops', 'cli_t1');
    const cancelOut = JSON.parse(logs.join('\n')) as {
      ok: boolean;
      cancelled: boolean;
      task: { status: string };
    };
    expect(cancelOut.ok).toBe(true);
    expect(cancelOut.cancelled).toBe(true);
    expect(cancelOut.task.status).toBe('cancelled');
  });

  it('requests authenticated Control Plane drain and guards safe-restart against active tasks or auth errors', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);

    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      expect(String(input)).toContain('/api/v1/drain');
      expect((init?.headers as Record<string, string>).authorization).toBe(
        `Bearer ${cfg.controlPlane.token}`,
      );
      return new Response(
        JSON.stringify({ ok: true, drained: true, remaining: [], durationMs: 42, state: 'draining' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const drainRes = await requestControlPlaneDrain({
      customHome: home,
      timeoutSec: 15,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(drainRes.reachable).toBe(true);
    expect(drainRes.drained).toBe(true);
    expect(drainRes.durationMs).toBe(42);

    // Aborts when remaining tasks exist and force=false
    const restartBlocked = vi.fn();
    const blockedRes = await safeRestartBackgroundService({
      customHome: home,
      platform: 'linux',
      timeoutSec: 10,
      logFn: () => {},
      drainFn: async () => ({
        reachable: true,
        ok: true,
        httpStatus: 200,
        state: 'draining',
        drained: false,
        remaining: ['im_turn:alpha'],
        durationMs: 10_000,
      }),
      restartFn: restartBlocked,
    });
    expect(blockedRes.restarted).toBe(false);
    expect(restartBlocked).not.toHaveBeenCalled();

    // Aborts on HTTP auth error
    const restartAuthErr = vi.fn();
    const authErrRes = await safeRestartBackgroundService({
      customHome: home,
      platform: 'darwin',
      logFn: () => {},
      drainFn: async () => ({
        reachable: true,
        ok: false,
        httpStatus: 401,
        state: 'error',
        drained: false,
        remaining: [],
        durationMs: 0,
        error: 'Unauthorized',
      }),
      restartFn: restartAuthErr,
    });
    expect(authErrRes.restarted).toBe(false);
    expect(restartAuthErr).not.toHaveBeenCalled();

    // Proceeds when drained cleanly
    const restartOk = vi.fn();
    const okRes = await safeRestartBackgroundService({
      customHome: home,
      platform: 'linux',
      logFn: () => {},
      drainFn: async () => ({
        reachable: true,
        ok: true,
        httpStatus: 200,
        state: 'draining',
        drained: true,
        remaining: [],
        durationMs: 120,
      }),
      restartFn: restartOk,
    });
    expect(okRes.restarted).toBe(true);
    expect(restartOk).toHaveBeenCalledTimes(1);
    expect(okRes.message).toContain('systemd-run');
  });
});
