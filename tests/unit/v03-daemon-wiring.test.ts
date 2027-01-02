import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { initHomeStorage, loadGlobalConfig, saveGlobalConfig } from '../../src/config/store.js';
import { AgyBotGateway } from '../../src/gateway/daemon.js';
import { BotSqliteStore } from '../../src/memory/sqlite-store.js';
import type { ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import type { WatchdogAlertEvent } from '../../src/scheduler/watchdog-service.js';

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-daemon-v03-'));
  initHomeStorage(dir);
  const cfg = loadGlobalConfig(dir);
  saveGlobalConfig(
    {
      ...cfg,
      controlPlane: {
        ...cfg.controlPlane,
        port: 0,
      },
      watchdog: {
        ...cfg.watchdog,
        enabled: true,
        checkIntervalSeconds: 45,
        crashLoopThreshold: 2,
        crashLoopWindowSeconds: 120,
        alertCooldownSeconds: 300,
      },
    },
    dir,
  );
  return dir;
}

function makeFakeAdapter(opts: {
  botId: string;
  channelId: string;
  type?: string;
  connected?: boolean;
  sendStatusCard?: ReturnType<typeof vi.fn>;
  sendText?: ReturnType<typeof vi.fn>;
}): ChannelAdapter {
  return {
    botId: opts.botId,
    channelId: opts.channelId,
    type: opts.type ?? 'feishu',
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getStatus: () => ({
      connected: opts.connected ?? true,
      state: opts.connected === false ? 'disconnected' : 'connected',
      lastError: opts.connected === false ? 'socket closed' : null,
    }),
    openStream: vi.fn(),
    sendText: opts.sendText ?? vi.fn(async () => 'msg-text'),
    sendApprovalCard: vi.fn(),
    updateApprovalCard: vi.fn(),
    sendQuestionCard: vi.fn(),
    updateQuestionCard: vi.fn(),
    sendEvolutionProposalCard: vi.fn(),
    updateEvolutionProposalCard: vi.fn(),
    sendMenuCard: vi.fn(),
    sendStatusCard: opts.sendStatusCard ?? vi.fn(async () => 'msg-card'),
    sendArtifact: vi.fn(),
  } as unknown as ChannelAdapter;
}

describe('v0.3 AgyBotGateway daemon wiring', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers running/queued tasks on start and respects watchdog/idle reaper lifecycle', async () => {
    const home = makeTempHome();
    tempDirs.push(home);
    new BotRegistry(home).createBot({ id: 'alpha', name: 'Alpha' });

    const preStore = BotSqliteStore.forBot('alpha', home);
    const runningTask = preStore.createTaskRun({ kind: 'im_turn', status: 'running', title: 'Turn 1' });
    const queuedTask = preStore.createTaskRun({ kind: 'cron', status: 'queued', title: 'Cron 1' });
    const okTask = preStore.createTaskRun({ kind: 'webhook', status: 'succeeded', title: 'Hook 1' });
    preStore.close();

    const logs: string[] = [];
    const gateway = new AgyBotGateway({ customHome: home, logger: (m) => logs.push(m) });
    expect(gateway.watchdogService.enabled).toBe(true);
    expect(gateway.watchdogService.checkIntervalSeconds).toBe(45);
    expect(gateway.watchdogService.crashLoopThreshold).toBe(2);

    const startReaperSpy = vi.spyOn(gateway.runtimePool, 'startIdleReaper');
    const stopReaperSpy = vi.spyOn(gateway.runtimePool, 'stopIdleReaper');
    const startWatchdogSpy = vi.spyOn(gateway.watchdogService, 'start');
    const stopWatchdogSpy = vi.spyOn(gateway.watchdogService, 'stop');

    await gateway.start();
    try {
      expect(startReaperSpy).toHaveBeenCalledTimes(1);
      expect(startWatchdogSpy).toHaveBeenCalledTimes(1);
      expect(gateway.watchdogService.getStatus().running).toBe(true);

      const store = gateway.sessionStore.getStore('alpha');
      expect(store.getTaskRun(runningTask.taskId)?.status).toBe('interrupted');
      expect(store.getTaskRun(runningTask.taskId)?.errorMessage).toBe(
        'Gateway restarted before task completed',
      );
      expect(store.getTaskRun(queuedTask.taskId)?.status).toBe('interrupted');
      expect(store.getTaskRun(okTask.taskId)?.status).toBe('succeeded');
      expect(logs.some((l) => l.includes('Recovered 2 interrupted task(s) for bot "alpha"'))).toBe(
        true,
      );
    } finally {
      await gateway.stop();
    }

    expect(stopWatchdogSpy).toHaveBeenCalledTimes(1);
    expect(stopReaperSpy).toHaveBeenCalled();
    expect(gateway.watchdogService.getStatus().running).toBe(false);
    expect(gateway.drainer.getState()).toBe('stopped');
  });

  it('dispatches unified cancelTask to scheduler, then webhook, then turnCoordinator', async () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });

    const cronCancel = vi.spyOn(gateway.scheduler, 'cancelTask');
    const hookCancel = vi.spyOn(gateway.webhookService, 'cancelTask');
    const turnCancel = vi.spyOn(gateway.turnCoordinator, 'cancelTask');

    cronCancel.mockReturnValueOnce(true);
    expect(await gateway.cancelTask('alpha', 't-cron')).toBe(true);
    expect(cronCancel).toHaveBeenCalledWith('alpha', 't-cron');
    expect(hookCancel).not.toHaveBeenCalled();
    expect(turnCancel).not.toHaveBeenCalled();

    cronCancel.mockReturnValueOnce(false);
    hookCancel.mockReturnValueOnce(true);
    expect(await gateway.cancelTask('alpha', 't-hook')).toBe(true);
    expect(hookCancel).toHaveBeenCalledWith('alpha', 't-hook');
    expect(turnCancel).not.toHaveBeenCalled();

    cronCancel.mockReturnValueOnce(false);
    hookCancel.mockReturnValueOnce(false);
    turnCancel.mockResolvedValueOnce(true);
    expect(await gateway.cancelTask('alpha', 't-turn')).toBe(true);
    expect(turnCancel).toHaveBeenCalledWith('alpha', 't-turn');

    await gateway.stop();
  });

  it('wires watchdog probes and falls back to another bot healthy channel for alerts', async () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'alpha', name: 'Alpha' });
    registry.createBot({ id: 'beta', name: 'Beta' });
    registry.updateBot('alpha', (b) => ({
      ...b,
      hindsight: { ...b.hindsight, enabled: true, baseUrl: 'http://127.0.0.1:19999' },
    }));
    registry.updateBot('beta', (b) => ({
      ...b,
      quotaAlert: {
        ...b.quotaAlert,
        targetChannelId: 'beta-feishu',
        targetChatId: 'oc_ops',
        targetChatType: 'p2p',
      },
    }));

    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });
    const alphaDown = makeFakeAdapter({ botId: 'alpha', channelId: 'alpha-feishu', connected: false });
    const sendStatusCard = vi.fn(async () => 'alert-card');
    const betaHealthy = makeFakeAdapter({
      botId: 'beta',
      channelId: 'beta-feishu',
      connected: true,
      sendStatusCard,
    });
    gateway.channelManager.register(alphaDown);
    gateway.channelManager.register(betaHealthy);

    const emitted: Array<{ type: string; data: unknown }> = [];
    vi.spyOn(gateway.controlServer, 'emitEvent').mockImplementation((evt) => {
      emitted.push(evt);
    });

    const deliver = (
      gateway as unknown as { deliverWatchdogAlert: (e: WatchdogAlertEvent) => Promise<void> }
    ).deliverWatchdogAlert.bind(gateway);
    const collectChannels = (
      gateway as unknown as { collectWatchdogChannels: () => Array<{ channelId: string; connected: boolean }> }
    ).collectWatchdogChannels.bind(gateway);
    const collectHindsight = (
      gateway as unknown as { collectWatchdogHindsightEndpoints: () => Array<{ botId: string; url: string }> }
    ).collectWatchdogHindsightEndpoints.bind(gateway);

    expect(collectChannels()).toEqual([
      expect.objectContaining({ channelId: 'alpha-feishu', connected: false }),
      expect.objectContaining({ channelId: 'beta-feishu', connected: true }),
    ]);
    expect(collectHindsight()).toEqual([
      expect.objectContaining({ botId: 'alpha', url: 'http://127.0.0.1:19999' }),
    ]);

    await deliver({
      type: 'triggered',
      timestamp: Date.now(),
      finding: {
        fingerprint: 'channel_disconnect:alpha:alpha-feishu',
        category: 'channel_disconnect',
        severity: 'critical',
        botId: 'alpha',
        target: 'alpha-feishu',
        title: 'Channel disconnected',
        message: 'alpha-feishu has been disconnected',
        detectedAt: Date.now(),
      },
    });
    expect(sendStatusCard).toHaveBeenCalledTimes(1);
    expect(sendStatusCard).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'beta-feishu', chatId: 'oc_ops' }),
      expect.stringContaining('Channel disconnected'),
      expect.stringContaining('alpha-feishu has been disconnected'),
    );

    await gateway.stop();
    expect(emitted).toBeDefined();
  });

  it('drains in-flight work before stopping subsystems and marks remaining tasks interrupted', async () => {
    const home = makeTempHome();
    tempDirs.push(home);
    new BotRegistry(home).createBot({ id: 'alpha', name: 'Alpha' });

    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });
    await gateway.start();

    const order: string[] = [];
    const origDrain = gateway.drainer.beginDrain.bind(gateway.drainer);
    vi.spyOn(gateway.drainer, 'beginDrain').mockImplementation(async (timeoutMs) => {
      order.push('beginDrain:start');
      const res = await origDrain(timeoutMs);
      order.push('beginDrain:end');
      return res;
    });
    vi.spyOn(gateway.watchdogService, 'stop').mockImplementation(() => {
      order.push('watchdog.stop');
    });
    vi.spyOn(gateway.runtimePool, 'stopIdleReaper').mockImplementation(() => {
      order.push('idleReaper.stop');
    });
    vi.spyOn(gateway.scheduler, 'stop').mockImplementation(() => {
      order.push('scheduler.stop');
    });
    vi.spyOn(gateway.evolutionEngine, 'stop').mockImplementation(() => {
      order.push('evolution.stop');
    });
    vi.spyOn(gateway.interactionBridge, 'cancelAll').mockImplementation(() => {
      order.push('interactionBridge.cancelAll');
    });
    vi.spyOn(
      gateway as unknown as { recoverInterruptedTasks: (reason: string) => number },
      'recoverInterruptedTasks',
    ).mockImplementation((reason: string) => {
      order.push('recoverInterruptedTasks');
      return gateway.sessionStore.getStore('alpha').markRunningTasksInterrupted(reason);
    });
    vi.spyOn(gateway.channelManager, 'stopAll').mockImplementation(async () => {
      order.push('channelManager.stopAll');
    });
    vi.spyOn(gateway.runtimePool, 'stopAll').mockImplementation(async () => {
      order.push('runtimePool.stopAll');
    });
    const origControlStop = gateway.controlServer.stop.bind(gateway.controlServer);
    vi.spyOn(gateway.controlServer, 'stop').mockImplementation(async () => {
      order.push('controlServer.stop');
      await origControlStop();
    });
    const origCloseAll = gateway.sessionStore.closeAll.bind(gateway.sessionStore);
    vi.spyOn(gateway.sessionStore, 'closeAll').mockImplementation(() => {
      order.push('sessionStore.closeAll');
      origCloseAll();
    });
    const origMarkStopped = gateway.drainer.markStopped.bind(gateway.drainer);
    vi.spyOn(gateway.drainer, 'markStopped').mockImplementation(() => {
      order.push('drainer.markStopped');
      origMarkStopped();
    });

    const staleTask = gateway.sessionStore
      .getStore('alpha')
      .createTaskRun({ kind: 'im_turn', status: 'running', title: 'In-flight turn' });

    let releaseWork!: () => void;
    const workPromise = gateway.drainer.track('active-turn', async () => {
      await new Promise<void>((resolve) => {
        releaseWork = resolve;
      });
      order.push('work:finished');
    });

    const stop1 = gateway.stop({ drainTimeoutMs: 2_000 });
    const stop2 = gateway.stop({ drainTimeoutMs: 2_000 });
    expect(stop1).toBe(stop2);

    await new Promise((r) => setTimeout(r, 25));
    expect(gateway.drainer.getState()).toBe('draining');
    releaseWork();
    await Promise.all([workPromise, stop1]);

    expect(order).toEqual([
      'beginDrain:start',
      'work:finished',
      'beginDrain:end',
      'controlServer.stop',
      'scheduler.stop',
      'watchdog.stop',
      'evolution.stop',
      'idleReaper.stop',
      'interactionBridge.cancelAll',
      'runtimePool.stopAll',
      'channelManager.stopAll',
      'recoverInterruptedTasks',
      'sessionStore.closeAll',
      'drainer.markStopped',
    ]);

    const checkStore = BotSqliteStore.forBot('alpha', home);
    try {
      expect(checkStore.getTaskRun(staleTask.taskId)?.status).toBe('interrupted');
    } finally {
      checkStore.close();
    }
  });

  it('waits for an already-draining drainer on stop() and keeps safe teardown order', async () => {
    const home = makeTempHome();
    tempDirs.push(home);
    new BotRegistry(home).createBot({ id: 'alpha', name: 'Alpha' });

    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });
    await gateway.start();

    const order: string[] = [];
    vi.spyOn(gateway.interactionBridge, 'cancelAll').mockImplementation((reason) => {
      order.push(`interactionBridge.cancelAll:${reason}`);
    });
    vi.spyOn(gateway.runtimePool, 'stopAll').mockImplementation(async () => {
      order.push('runtimePool.stopAll');
    });
    vi.spyOn(gateway.channelManager, 'stopAll').mockImplementation(async () => {
      order.push('channelManager.stopAll');
    });
    const origRecover = (
      gateway as unknown as { recoverInterruptedTasks: (reason: string) => number }
    ).recoverInterruptedTasks.bind(gateway);
    vi.spyOn(
      gateway as unknown as { recoverInterruptedTasks: (reason: string) => number },
      'recoverInterruptedTasks',
    ).mockImplementation((reason) => {
      order.push('recoverInterruptedTasks');
      return origRecover(reason);
    });

    let releaseWork!: () => void;
    const workPromise = gateway.drainer.track('active-before-stop', async () => {
      await new Promise<void>((resolve) => {
        releaseWork = resolve;
      });
      order.push('work:finished');
    });

    // Put drainer into 'draining' before gateway.stop() is invoked (e.g. via /api/v1/drain)
    const preDrainPromise = gateway.drainer.beginDrain(2_000);
    expect(gateway.drainer.getState()).toBe('draining');

    const stopPromise = gateway.stop({ drainTimeoutMs: 2_000 });
    await new Promise((r) => setTimeout(r, 25));
    // Must still be waiting for active work rather than tearing down prematurely
    expect(order).toEqual([]);

    releaseWork();
    await Promise.all([workPromise, preDrainPromise, stopPromise]);

    expect(order).toEqual([
      'work:finished',
      'interactionBridge.cancelAll:Gateway stopping',
      'runtimePool.stopAll',
      'channelManager.stopAll',
      'recoverInterruptedTasks',
    ]);
  });

  it('resolves dynamic controlUrl after ephemeral port binding', async () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });

    const poolOpts = (
      gateway.runtimePool as unknown as { options: { controlUrl?: () => string | undefined } }
    ).options;
    expect(typeof poolOpts.controlUrl).toBe('function');

    await gateway.start();
    try {
      expect(gateway.controlServer.port).toBeGreaterThan(0);
      expect(poolOpts.controlUrl!()).toBe(gateway.controlServer.baseUrl);
      expect(poolOpts.controlUrl!()).not.toContain(':0');
    } finally {
      await gateway.stop();
    }
  });

  it('forwards watchdog crash-loop config to BotRuntimePool and wires getAuthSignals', async () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });

    const crashStats = gateway.runtimePool.getCrashStats('alpha');
    expect(crashStats.threshold).toBe(2);
    expect(crashStats.windowMs).toBe(120_000);

    const authChannel = makeFakeAdapter({
      botId: 'alpha',
      channelId: 'alpha-feishu',
      connected: false,
    });
    vi.spyOn(authChannel, 'getStatus').mockReturnValue({
      connected: false,
      state: 'disconnected',
      lastError: '401 Unauthorized: invalid app secret',
    });
    gateway.channelManager.register(authChannel);

    const gatewayLog = (gateway as unknown as { log: (m: string) => void }).log;
    gatewayLog('[alpha-feishu] request failed with 403 Forbidden');
    gatewayLog('[alpha-feishu] token expired during sync');
    // Watchdog's own log must NOT increment auth failure count (avoid self-amplifying loop)
    gatewayLog('[watchdog] Auth failure: alpha (alpha-feishu): 401 Unauthorized');

    const res = await gateway.watchdogService.runOnce();
    const authFinding = res.findings.find((f) => f.category === 'auth_failure');
    expect(authFinding).toBeDefined();
    expect(authFinding?.botId).toBe('alpha');
    expect(authFinding?.target).toBe('alpha-feishu');
    expect(authFinding?.details?.failureCount).toBe(3);

    await gateway.stop();
  });

  it('resolves live TurnCoordinator activeTurnContext inside ControlPlaneServer delegation run', async () => {
    const home = makeTempHome();
    tempDirs.push(home);
    const token = loadGlobalConfig(home).controlPlane.token;
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'chief', name: 'Chief' });
    registry.createBot({ id: 'researcher', name: 'Researcher' });

    const gateway = new AgyBotGateway({ customHome: home, logger: () => {} });
    const liveCtx = {
      botId: 'chief',
      chatKey: 'feishu-chief:p2p:oc_live',
      parentTaskId: 'task_live_123',
      callChain: ['chief'],
      originChannelId: 'feishu-chief',
      originChatId: 'oc_live',
      originChatType: 'p2p' as const,
      originUserId: 'ou_live_owner',
    };
    const ctxSpy = vi
      .spyOn(gateway.turnCoordinator, 'getActiveTurnContext')
      .mockReturnValue(liveCtx);
    const delegateSpy = vi.spyOn(gateway.delegationCoordinator, 'delegate').mockResolvedValue({
      taskId: 'del_1',
      targetBotId: 'researcher',
      status: 'succeeded',
      response: 'ok',
    });

    await gateway.start();
    try {
      const resp = await fetch(
        `${gateway.controlServer.baseUrl}/api/v1/internal/delegations/run`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sourceBotId: 'chief',
            targetBotId: 'researcher',
            task: 'Run follow-up',
            sourceChatKey: 'feishu-chief:p2p:oc_live',
          }),
        },
      );
      expect(resp.status).toBe(200);
      expect(ctxSpy).toHaveBeenCalledWith('feishu-chief:p2p:oc_live');
      expect(delegateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceBotId: 'chief',
          targetBotId: 'researcher',
          parentTaskId: 'task_live_123',
          callChain: ['chief'],
          originChannelId: 'feishu-chief',
          originChatId: 'oc_live',
          originChatType: 'p2p',
          originUserId: 'ou_live_owner',
        }),
      );
    } finally {
      await gateway.stop();
    }
  });
});
