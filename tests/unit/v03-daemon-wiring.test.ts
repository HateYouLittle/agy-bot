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
      'watchdog.stop',
      'idleReaper.stop',
      'scheduler.stop',
      'evolution.stop',
      'channelManager.stopAll',
      'runtimePool.stopAll',
      'controlServer.stop',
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
});
