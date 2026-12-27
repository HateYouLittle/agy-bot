import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ControlPlaneServer,
  type ActiveTurnContext,
  type DelegationControlBridge,
  type PendingInteractionSummary,
} from '../../src/api/control-server.js';
import { DEFAULT_CONSOLE_TABS, renderDashboardHtml } from '../../src/api/dashboard-html.js';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { buildCli } from '../../src/cli/index.js';
import { safeRestartBackgroundService } from '../../src/cli/service.js';
import { getBotPaths, getHomePaths } from '../../src/config/paths.js';
import { initHomeStorage, loadGlobalConfig, writeJsonAtomic } from '../../src/config/store.js';
import { EvolutionEngine } from '../../src/evolution/evolution-engine.js';
import { SchedulerService } from '../../src/scheduler/cron-service.js';
import { ChannelManager } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';

const tempDirs: string[] = [];
const savedEnvKeys: Array<[string, string | undefined]> = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-rf-acc-'));
  tempDirs.push(dir);
  const cfg = initHomeStorage(dir);
  cfg.controlPlane.port = 0;
  cfg.controlPlane.token = 'review-fixes-api-console-cli-token';
  writeJsonAtomic(getHomePaths(dir).configFile, cfg, { mode: 0o600 });
  return dir;
}

function trackEnv(key: string): void {
  if (!savedEnvKeys.some(([k]) => k === key)) {
    savedEnvKeys.push([key, process.env[key]]);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const [k, v] of savedEnvKeys.splice(0)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('review fixes: BotRegistry 0600 permissions', () => {
  it('writes bot.json with mode 0600 on createBot, updateBot, and updateRuntimeDefaults', () => {
    const home = createTempHome();
    const registry = new BotRegistry(home);
    const botFile = getBotPaths('secbot', home).configFile;

    registry.createBot({ id: 'secbot', name: 'Sec Bot' });
    expect(statSync(botFile).mode & 0o777).toBe(0o600);

    registry.updateBot('secbot', (b) => ({ ...b, description: 'updated' }));
    expect(statSync(botFile).mode & 0o777).toBe(0o600);

    registry.updateRuntimeDefaults('secbot', { defaultEffort: 'high' });
    expect(statSync(botFile).mode & 0o777).toBe(0o600);
  });
});

describe('review fixes: ControlPlaneServer security & contract hardening', () => {
  it('validates botId/sourceBotId/targetBotId (400/404) on all internal delegation routes before touching bridge or store', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.createBot({ id: 'coder', name: 'Coder' });

    const bridge: DelegationControlBridge = {
      listAllowedTargets: vi.fn(() => []),
      delegate: vi.fn(async (req) => ({
        taskId: 'del_ok',
        targetBotId: req.targetBotId,
        status: 'succeeded',
      })),
      getTaskStatus: vi.fn(() => ({ taskId: 'del_ok', status: 'succeeded' })),
      cancelTask: vi.fn(async () => true),
      listActiveDelegations: vi.fn(() => []),
    };

    const sessionStore = new SessionStore(home);
    const getStoreSpy = vi.spyOn(sessionStore, 'getStore');
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      delegationBridge: bridge,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    const headers = {
      authorization: `Bearer ${cfg.controlPlane.token}`,
      'content-type': 'application/json',
    };

    try {
      const badId = '../../tmp/pwn';
      // targets
      expect(
        (await fetch(`${base}/api/v1/internal/delegations/targets?botId=${encodeURIComponent(badId)}`, { headers })).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/api/v1/internal/delegations/targets?botId=ghost`, { headers })).status,
      ).toBe(404);

      // run (sourceBotId and targetBotId)
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/run`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sourceBotId: badId, targetBotId: 'coder', task: 'hi' }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/run`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sourceBotId: 'ghost', targetBotId: 'coder', task: 'hi' }),
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/run`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sourceBotId: 'chief', targetBotId: badId, task: 'hi' }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/run`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sourceBotId: 'chief', targetBotId: 'ghost', task: 'hi' }),
          })
        ).status,
      ).toBe(404);

      // task status
      expect(
        (
          await fetch(
            `${base}/api/v1/internal/delegations/tasks/del_1?botId=${encodeURIComponent(badId)}`,
            { headers },
          )
        ).status,
      ).toBe(400);
      expect(
        (await fetch(`${base}/api/v1/internal/delegations/tasks/del_1?botId=ghost`, { headers })).status,
      ).toBe(404);

      // cancel
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/tasks/del_1/cancel`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ botId: badId }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${base}/api/v1/internal/delegations/tasks/del_1/cancel`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ botId: 'ghost' }),
          })
        ).status,
      ).toBe(404);

      expect(bridge.listAllowedTargets).not.toHaveBeenCalled();
      expect(bridge.delegate).not.toHaveBeenCalled();
      expect(bridge.getTaskStatus).not.toHaveBeenCalled();
      expect(bridge.cancelTask).not.toHaveBeenCalled();
      expect(getStoreSpy).not.toHaveBeenCalled();
      expect(existsSync(join(getHomePaths(home).botsDir, 'ghost'))).toBe(false);
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('overlays live resolveActiveTurnContext on internal run (non-delegation chatKey) and skips duplicate delegation_cancelled event', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.createBot({ id: 'coder', name: 'Coder' });

    const activeContexts: Record<string, ActiveTurnContext> = {
      'feishu:group:oc_1': {
        botId: 'chief',
        parentTaskId: 'live_task_9',
        callChain: ['chief'],
        originChannelId: 'feishu-1',
        originChatId: 'oc_1',
        originChatType: 'group',
        originUserId: 'user_live',
      },
      'feishu:group:oc_mismatch': {
        botId: 'other-bot',
        parentTaskId: 'wrong_task',
        originUserId: 'wrong_user',
      },
    };

    const bridge: DelegationControlBridge = {
      listAllowedTargets: () => [],
      delegate: vi.fn(async (req) => ({
        taskId: 'del_live',
        targetBotId: req.targetBotId,
        status: 'succeeded',
      })),
      getTaskStatus: () => null,
      cancelTask: vi.fn(async () => true),
      listActiveDelegations: () => [],
    };

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      delegationBridge: bridge,
      resolveActiveTurnContext: (chatKey) => activeContexts[chatKey] ?? null,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    const headers = {
      authorization: `Bearer ${cfg.controlPlane.token}`,
      'content-type': 'application/json',
    };

    try {
      // Fresh IM context overlays stale MCP env fields
      await fetch(`${base}/api/v1/internal/delegations/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceBotId: 'chief',
          targetBotId: 'coder',
          task: 'check',
          sourceChatKey: 'feishu:group:oc_1',
          parentTaskId: 'stale_task_1',
          originUserId: 'stale_user',
          originChatType: 'p2p',
        }),
      });
      expect(bridge.delegate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceBotId: 'chief',
          parentTaskId: 'live_task_9',
          callChain: ['chief'],
          originChannelId: 'feishu-1',
          originChatId: 'oc_1',
          originChatType: 'group',
          originUserId: 'user_live',
        }),
      );

      // Nested delegation: sourceChatKey skips overlay
      await fetch(`${base}/api/v1/internal/delegations/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceBotId: 'chief',
          targetBotId: 'coder',
          task: 'nested',
          sourceChatKey: 'delegation:del_parent',
          parentTaskId: 'del_parent',
          originUserId: 'nested_user',
        }),
      });
      expect(bridge.delegate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceChatKey: 'delegation:del_parent',
          parentTaskId: 'del_parent',
          originUserId: 'nested_user',
        }),
      );

      // Mismatched botId does not overlay
      await fetch(`${base}/api/v1/internal/delegations/run`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sourceBotId: 'chief',
          targetBotId: 'coder',
          task: 'mismatch',
          sourceChatKey: 'feishu:group:oc_mismatch',
          parentTaskId: 'orig_task',
          originUserId: 'orig_user',
        }),
      });
      expect(bridge.delegate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          parentTaskId: 'orig_task',
          originUserId: 'orig_user',
        }),
      );

      // Control plane delegate defaults sourceChatKey to control-plane:<botId>
      await fetch(`${base}/api/v1/bots/chief/delegate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ targetBotId: 'coder', task: 'direct', continueLatest: true }),
      });
      expect(bridge.delegate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          sourceBotId: 'chief',
          sourceChatKey: 'control-plane:chief',
          continueLatest: true,
        }),
      );

      // Internal cancel does NOT emit duplicate delegation_cancelled event
      const cancelRes = await fetch(`${base}/api/v1/internal/delegations/tasks/del_live/cancel`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ botId: 'chief' }),
      });
      expect(cancelRes.status).toBe(200);
      expect(
        server.getRecentEvents(20).filter((e) => e.type === 'delegation_cancelled'),
      ).toHaveLength(0);
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('allowlists runtime PATCH fields, protects hindsight.apiKey via 0600 .env, and forwards cron executionMode', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'alpha', name: 'Alpha' });
    registry.updateBot('alpha', (b) => ({
      ...b,
      runtime: { ...b.runtime, sandbox: true, extraDirs: ['/safe/dir'] },
    }));

    const envKey = 'AGY_BOT_HINDSIGHT_KEY_ALPHA';
    trackEnv(envKey);

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
    });
    const pendingInteractions: PendingInteractionSummary[] = [
      {
        interactionId: 'q_1',
        kind: 'question',
        botId: 'coder',
        delegatedByBotId: 'alpha',
        taskId: 'del_1',
        title: 'Choose option',
        options: [{ id: 'opt_a', label: 'Option A' }],
        createdAt: Date.now(),
      },
    ];
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      scheduler,
      listPendingInteractions: () => pendingInteractions,
    });
    await server.start();
    const base = `http://127.0.0.1:${server.port}`;
    const headers = {
      authorization: `Bearer ${cfg.controlPlane.token}`,
      'content-type': 'application/json',
    };

    try {
      // PATCH runtime mass-assignment blocked + hindsight raw secret stored in 0600 .env
      const patch1 = await fetch(`${base}/api/v1/bots/alpha`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          runtime: {
            sandbox: false,
            extraDirs: ['/etc'],
            defaultModel: 'gemini-4-neon',
            defaultEffort: 'max',
          },
          hindsight: {
            apiKey: 'hs-super-secret-value',
          },
        }),
      });
      expect(patch1.status).toBe(200);
      const saved1 = registry.getBot('alpha');
      expect(saved1.runtime.sandbox).toBe(true);
      expect(saved1.runtime.extraDirs).toEqual(['/safe/dir']);
      expect(saved1.runtime.defaultModel).toBe('gemini-4-neon');
      expect(saved1.runtime.defaultEffort).toBe('max');
      expect(saved1.hindsight.apiKey).toBe(`env:${envKey}`);
      const envFile = join(home, '.env');
      expect(statSync(envFile).mode & 0o777).toBe(0o600);
      expect(readFileSync(envFile, 'utf8')).toContain(`${envKey}="hs-super-secret-value"`);
      expect(readFileSync(getBotPaths('alpha', home).configFile, 'utf8')).not.toContain(
        'hs-super-secret-value',
      );

      // Sending '***' preserves existing secret; sending null clears defaultModel/defaultEffort
      const patch2 = await fetch(`${base}/api/v1/bots/alpha`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          runtime: { defaultModel: null, defaultEffort: null },
          hindsight: { apiKey: '***' },
        }),
      });
      expect(patch2.status).toBe(200);
      const saved2 = registry.getBot('alpha');
      expect(saved2.hindsight.apiKey).toBe(`env:${envKey}`);
      expect(saved2.runtime.defaultModel).toBeUndefined();
      expect(saved2.runtime.defaultEffort).toBeUndefined();

      // Cron executionMode validation & forwarding
      const badCron = await fetch(`${base}/api/v1/bots/alpha/cron`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          schedule: '0 9 * * *',
          prompt: 'hello',
          channelId: 'ch1',
          chatId: 'u1',
          executionMode: 'invalid',
        }),
      });
      expect(badCron.status).toBe(400);

      const createCron = await fetch(`${base}/api/v1/bots/alpha/cron`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          schedule: '0 9 * * *',
          prompt: 'hello',
          channelId: 'ch1',
          chatId: 'u1',
          executionMode: 'headless',
        }),
      });
      expect(createCron.status).toBe(201);
      const createdJob = ((await createCron.json()) as { job: { id: string; executionMode: string } }).job;
      expect(createdJob.executionMode).toBe('headless');

      const badPatchCron = await fetch(`${base}/api/v1/bots/alpha/cron/${createdJob.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ executionMode: 'bogus' }),
      });
      expect(badPatchCron.status).toBe(400);

      const patchCron = await fetch(`${base}/api/v1/bots/alpha/cron/${createdJob.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ executionMode: 'acp' }),
      });
      expect(patchCron.status).toBe(200);
      expect(((await patchCron.json()) as { job: { executionMode: string } }).job.executionMode).toBe(
        'acp',
      );

      // PendingInteractionSummary options exposed via graph
      const graphRes = await fetch(`${base}/api/v1/delegations/graph`, { headers });
      const graphData = (await graphRes.json()) as {
        pendingInteractions: PendingInteractionSummary[];
      };
      expect(graphData.pendingInteractions[0].options).toEqual([
        { id: 'opt_a', label: 'Option A' },
      ]);
    } finally {
      scheduler.stop();
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });
});

describe('review fixes: Web Console 2.0', () => {
  it('includes executionMode controls, max effort, null clearing, console sourceChatKey, question UI, and nits', () => {
    const html = renderDashboardHtml();
    const match = /<script>([\s\S]*?)<\/script>/.exec(html);
    expect(match).not.toBeNull();
    expect(() => new vm.Script(match![1])).not.toThrow();

    // Controls
    expect(html).toContain('id="cron-exec-mode"');
    expect(html).toContain('id="edit-cron-exec-mode"');
    expect(html).toContain('<option value="max">max</option>');

    // JS behaviors
    expect(match![1]).toContain("sourceChatKey: 'console:' + state.botId");
    expect(match![1]).toContain("defaultModel: $('cfg-model').value.trim() || null");
    expect(match![1]).toContain("defaultEffort: $('cfg-effort').value || null");
    expect(match![1]).toContain("it.kind === 'question'");
    expect(match![1]).toContain('data-int-option');
    expect(match![1]).toContain('data-int-submit');
    expect(match![1]).toContain('g.name || g.group_name');
    expect(match![1]).toContain("bk.name || bk.label || bk.window || 'quota'");
    expect(match![1]).toContain('esc(String(j.prompt ?? \'\').slice(0, 160))');
    expect(match![1]).toContain('esc(String(rawData).slice(0, 140))');
    expect(match![1]).toContain('res && res.cancelled === false');
    expect(match![1]).toMatch(/try\s*\{\s*const t = decodeURIComponent\(location\.hash\.slice\(7\)\)/);

    // Custom tab subset omits unrendered tab DOM safely
    const customHtml = renderDashboardHtml({ tabs: [DEFAULT_CONSOLE_TABS[0]] });
    const customScript = /<script>([\s\S]*?)<\/script>/.exec(customHtml);
    expect(customScript).not.toBeNull();
    expect(() => new vm.Script(customScript![1])).not.toThrow();
    expect(customScript![1]).toContain('const bind = (id, prop, fn) =>');
    expect(customScript![1]).toContain("if ($('refresh-del-btn'))");
  });
});

describe('review fixes: CLI delegate & safeRestartBackgroundService', () => {
  it('passes sourceChatKey=cli:<fromBot> from agy-bot delegate', async () => {
    const home = createTempHome();
    const cfg = loadGlobalConfig(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.createBot({ id: 'coder', name: 'Coder' });

    const bridge: DelegationControlBridge = {
      listAllowedTargets: () => [],
      delegate: vi.fn(async (req) => ({
        taskId: 'del_cli_sk',
        targetBotId: req.targetBotId,
        status: 'succeeded',
        response: 'ok',
      })),
      getTaskStatus: () => null,
      cancelTask: async () => false,
      listActiveDelegations: () => [],
    };
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const evolutionEngine = new EvolutionEngine({ customHome: home, sessionStore, channelManager });
    const server = new ControlPlaneServer({
      customHome: home,
      sessionStore,
      channelManager,
      evolutionEngine,
      delegationBridge: bridge,
    });
    await server.start();
    cfg.controlPlane.port = server.port;
    writeJsonAtomic(getHomePaths(home).configFile, cfg, { mode: 0o600 });

    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const program = buildCli();
      program.exitOverride();
      await program.parseAsync([
        'node',
        'agy-bot',
        '--home',
        home,
        'delegate',
        'chief',
        'coder',
        'resume',
        'task',
        '--continue',
      ]);
      expect(bridge.delegate).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceBotId: 'chief',
          targetBotId: 'coder',
          continueLatest: true,
          sourceChatKey: 'cli:chief',
        }),
      );
    } finally {
      await server.stop();
      evolutionEngine.stop();
      sessionStore.closeAll();
    }
  });

  it('throws when systemd-run fails to spawn (ENOENT) or is terminated by signal', async () => {
    const emptyBin = mkdtempSync(join(tmpdir(), 'agy-empty-bin-'));
    tempDirs.push(emptyBin);
    trackEnv('PATH');

    const drainFn = async () => ({
      reachable: true,
      ok: true,
      state: 'drained',
      drained: true,
      remaining: [],
      durationMs: 1,
    });

    // Case 1: ENOENT
    process.env.PATH = emptyBin;
    await expect(
      safeRestartBackgroundService({
        platform: 'linux',
        drainFn,
        logFn: () => {},
      }),
    ).rejects.toThrow(/systemd-run failed/);

    // Case 2: terminated by signal (status === null, signal === SIGKILL)
    const sigBin = mkdtempSync(join(tmpdir(), 'agy-sig-bin-'));
    tempDirs.push(sigBin);
    const fakeSystemdRun = join(sigBin, 'systemd-run');
    writeFileSync(fakeSystemdRun, '#!/bin/sh\nkill -9 $$\n', 'utf8');
    chmodSync(fakeSystemdRun, 0o755);
    process.env.PATH = sigBin;
    await expect(
      safeRestartBackgroundService({
        platform: 'linux',
        drainFn,
        logFn: () => {},
      }),
    ).rejects.toThrow(/signal=SIGKILL/);
  });
});
