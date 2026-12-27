import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import { initHomeStorage } from '../../src/config/store.js';
import { WebhookHttpError, WebhookService } from '../../src/hooks/webhook-service.js';
import type { EphemeralAcpPromptOptions, EphemeralAcpPromptResult } from '../../src/runtime/ephemeral-acp-runner.js';
import { DrainInProgressError, GatewayDrainer } from '../../src/runtime/gateway-drainer.js';
import { ModelRouter } from '../../src/runtime/model-router.js';
import type { AgyUsageResult } from '../../src/runtime/usage-fetcher.js';
import { SchedulerService } from '../../src/scheduler/cron-service.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import type { DeliveryTarget, OutboundArtifact } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bot-v03-bg-'));
  tempDirs.push(dir);
  initHomeStorage(dir);
  return dir;
}

function makeFakeUsage(): AgyUsageResult {
  return {
    status: 'SUCCESS',
    groups: [
      {
        name: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Gemini 4 Helium',
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remaining_fraction: 0.72,
            reset_time: '2026-12-30T00:00:00Z',
          },
        ],
      },
    ],
  };
}

function makeFakeAdapter(botId: string, channelId: string) {
  const statusCards: Array<{ target: DeliveryTarget; title: string; markdown: string }> = [];
  const artifacts: Array<{ target: DeliveryTarget; artifact: OutboundArtifact }> = [];
  const usageCards: number[] = [];
  let seq = 0;

  const adapter: ChannelAdapter = {
    channelId,
    botId,
    type: 'feishu',
    start: async () => {},
    stop: async () => {},
    getStatus: () => ({ connected: true, state: 'connected' }),
    openStream: async () => {
      throw new Error('not used');
    },
    sendText: async () => `txt_${++seq}`,
    sendApprovalCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateApprovalCard: async () => {},
    sendQuestionCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateQuestionCard: async () => {},
    sendEvolutionProposalCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateEvolutionProposalCard: async () => {},
    sendMenuCard: async () => {},
    sendStatusCard: async (target, title, markdown) => {
      statusCards.push({ target, title, markdown });
      return `card_${++seq}`;
    },
    sendUsageCard: async (target) => {
      usageCards.push(1);
      return { channelId, messageId: `usage_${++seq}`, chatId: target.chatId };
    },
    sendArtifact: async (target, artifact) => {
      artifacts.push({ target, artifact });
    },
  };

  return { adapter, statusCards, artifacts, usageCards };
}

function makeAcpResult(overrides?: Partial<EphemeralAcpPromptResult>): EphemeralAcpPromptResult {
  return {
    text: 'ACP background report ready.',
    toolCallsCount: 3,
    durationMs: 420,
    requestedModel: 'gemini-4-neon',
    actualModel: 'gemini-4-helium',
    fallbackUsed: true,
    fallbackReason: 'rate_limit: 429 too many requests',
    sessionId: 'acp_sess_001',
    conversationId: 'acp_sess_001',
    stopReason: 'end_turn',
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor<T>(fn: () => T | undefined | null, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined && val !== null) return val;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('v0.3 SchedulerService ACP runner, TaskLedger, drain, and cancel', () => {
  it('runs cron job in acp mode, tracks drain & TaskLedger fallback metadata, and delivers queued artifacts', async () => {
    const home = createTempHome();
    const bot = new BotRegistry(home).createBot({ id: 'cbot', name: 'Cron Bot', defaultModel: 'gemini-4-neon' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter(bot.id, 'fs-cron');
    channelManager.register(feishu.adapter);

    const artifactFile = join(home, 'report.txt');
    writeFileSync(artifactFile, 'hello report', 'utf8');

    const drainer = new GatewayDrainer();
    const modelRouter = new ModelRouter({ fetchUsage: async () => makeFakeUsage() });
    const acpCalls: EphemeralAcpPromptOptions[] = [];
    let activeDuringRun = 0;

    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      drainer,
      modelRouter,
      runEphemeralAcp: async (opts) => {
        acpCalls.push(opts);
        activeDuringRun = drainer.activeCount();
        sessionStore
          .getStore(bot.id)
          .enqueueOutboundArtifact(opts.activeTurnChatKey!, artifactFile, 'Daily report');
        return makeAcpResult();
      },
      runPrompt: async () => {
        throw new Error('runPrompt should not be called in acp mode');
      },
    });

    try {
      const job = scheduler.createJob(bot.id, {
        name: 'ACP Daily Brief',
        schedule: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        jobType: 'prompt',
        executionMode: 'acp',
        prompt: 'Generate daily report',
        model: 'gemini-4-neon',
        channelId: 'fs-cron',
        chatId: 'oc_1',
      });
      expect(job.executionMode).toBe('acp');

      const outcome = await scheduler.runJobNow(bot.id, job.id);
      expect(outcome.status).toBe('ok');
      expect(outcome.delivered).toBe(true);
      expect(activeDuringRun).toBe(1);
      expect(drainer.activeCount()).toBe(0);

      expect(acpCalls).toHaveLength(1);
      expect(acpCalls[0].entrypoint).toBe('cron');
      expect(acpCalls[0].model).toBe('gemini-4-neon');
      expect(acpCalls[0].modelRouter).toBe(modelRouter);
      expect(acpCalls[0].activeTurnChatKey).toMatch(/^cron:/);

      expect(feishu.statusCards).toHaveLength(1);
      expect(feishu.statusCards[0].markdown).toContain('ACP background report ready.');
      expect(feishu.statusCards[0].markdown).toContain('gemini-4-helium');
      expect(feishu.statusCards[0].markdown).toContain('已降级');

      expect(feishu.artifacts).toHaveLength(1);
      expect(feishu.artifacts[0].artifact.filePath).toBe(artifactFile);
      expect(feishu.artifacts[0].artifact.caption).toBe('Daily report');

      const tasks = sessionStore.getStore(bot.id).listTaskRuns({ kind: 'cron' });
      expect(tasks).toHaveLength(1);
      expect(tasks[0].status).toBe('succeeded');
      expect(tasks[0].requestedModel).toBe('gemini-4-neon');
      expect(tasks[0].actualModel).toBe('gemini-4-helium');
      expect(tasks[0].fallbackReason).toBe('rate_limit: 429 too many requests');
      expect(tasks[0].toolCallsCount).toBe(3);
      expect(tasks[0].durationMs).toBe(420);
      expect(tasks[0].sessionId).toBe('acp_sess_001');
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });

  it('suppresses [NO_ALERT] in acp mode, and still delivers artifacts when queued alongside [NO_ALERT]', async () => {
    const home = createTempHome();
    new BotRegistry(home).createBot({ id: 'qcron', name: 'Quiet Cron' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter('qcron', 'fs-q');
    channelManager.register(feishu.adapter);

    const artifactFile = join(home, 'chart.txt');
    writeFileSync(artifactFile, 'chart bytes', 'utf8');

    let attachArtifact = false;
    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      runEphemeralAcp: async (opts) => {
        if (attachArtifact) {
          sessionStore
            .getStore('qcron')
            .enqueueOutboundArtifact(opts.activeTurnChatKey!, artifactFile, 'Attachment only');
        }
        return makeAcpResult({
          text: '[NO_ALERT]',
          fallbackUsed: false,
          fallbackReason: undefined,
          actualModel: 'gemini-4-neon',
        });
      },
    });

    try {
      const job = scheduler.createJob('qcron', {
        name: 'Quiet Check',
        schedule: '0 * * * *',
        prompt: 'Check status',
        channelId: 'fs-q',
        chatId: 'oc_q',
      });

      const suppressed = await scheduler.runJobNow('qcron', job.id);
      expect(suppressed.status).toBe('skipped');
      expect(suppressed.delivered).toBe(false);
      expect(feishu.statusCards).toHaveLength(0);
      expect(feishu.artifacts).toHaveLength(0);

      attachArtifact = true;
      const withArt = await scheduler.runJobNow('qcron', job.id);
      expect(withArt.status).toBe('ok');
      expect(withArt.delivered).toBe(true);
      expect(feishu.statusCards).toHaveLength(0);
      expect(feishu.artifacts).toHaveLength(1);

      const tasks = sessionStore.getStore('qcron').listTaskRuns({ kind: 'cron' });
      expect(tasks).toHaveLength(2);
      expect(tasks.every((t) => t.status === 'succeeded')).toBe(true);
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });

  it('uses headless fallback path for executionMode=headless and records text/usage_report in TaskLedger', async () => {
    const home = createTempHome();
    new BotRegistry(home).createBot({ id: 'hbot', name: 'Headless Bot' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter('hbot', 'fs-h');
    channelManager.register(feishu.adapter);

    let acpInvoked = 0;
    const headlessCalls: Array<{ botId: string; prompt: string; model?: string }> = [];

    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      fetchUsage: async () => makeFakeUsage(),
      runEphemeralAcp: async () => {
        acpInvoked += 1;
        return makeAcpResult();
      },
      runPrompt: async (opts) => {
        headlessCalls.push({ botId: opts.botId, prompt: opts.prompt, model: opts.model });
        return 'headless ok';
      },
    });

    try {
      const hJob = scheduler.createJob('hbot', {
        name: 'Legacy Headless',
        schedule: '0 8 * * *',
        jobType: 'prompt',
        executionMode: 'headless',
        prompt: 'Run legacy check',
        model: 'gemini-4-hydrogen',
        channelId: 'fs-h',
        chatId: 'oc_h',
      });
      expect(scheduler.listJobs('hbot')[0].executionMode).toBe('headless');

      const res1 = await scheduler.runJobNow('hbot', hJob.id);
      expect(res1.status).toBe('ok');
      expect(acpInvoked).toBe(0);
      expect(headlessCalls).toEqual([
        { botId: 'hbot', prompt: 'Run legacy check', model: 'gemini-4-hydrogen' },
      ]);

      const textJob = scheduler.createJob('hbot', {
        name: 'Reminder',
        schedule: '0 18 * * *',
        jobType: 'text',
        prompt: 'Stand up!',
        channelId: 'fs-h',
        chatId: 'oc_h',
      });
      const res2 = await scheduler.runJobNow('hbot', textJob.id);
      expect(res2.status).toBe('ok');

      const usageJob = scheduler.createJob('hbot', {
        name: 'Usage Push',
        schedule: '0 20 * * *',
        jobType: 'usage_report',
        prompt: 'quota',
        channelId: 'fs-h',
        chatId: 'oc_h',
      });
      const res3 = await scheduler.runJobNow('hbot', usageJob.id);
      expect(res3.status).toBe('ok');
      expect(feishu.usageCards).toHaveLength(1);

      const tasks = sessionStore.getStore('hbot').listTaskRuns({ kind: 'cron' });
      expect(tasks).toHaveLength(3);
      expect(tasks.every((t) => t.status === 'succeeded')).toBe(true);
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });

  it('skips scheduled ticks cleanly while draining', async () => {
    const home = createTempHome();
    new BotRegistry(home).createBot({ id: 'dbot', name: 'Drain Bot' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter('dbot', 'fs-d');
    channelManager.register(feishu.adapter);

    const drainer = new GatewayDrainer();
    let acpCalls = 0;
    const logs: string[] = [];

    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      drainer,
      now: () => Date.parse('2026-12-19T00:00:00Z'),
      onLog: (m) => logs.push(m),
      runEphemeralAcp: async () => {
        acpCalls += 1;
        return makeAcpResult();
      },
    });

    try {
      scheduler.createJob('dbot', {
        name: 'Due Job',
        schedule: '*/5 * * * *',
        prompt: 'run',
        channelId: 'fs-d',
        chatId: 'oc_d',
      });
      scheduler.updateQuotaAlertConfig('dbot', { enabled: true });

      await drainer.beginDrain(100);
      const result = await scheduler.tick(Date.parse('2026-12-19T01:00:00Z'));
      expect(result).toEqual({ jobsTriggered: 0, quotaChecksRun: 0 });
      expect(acpCalls).toBe(0);
      expect(logs.some((l) => l.includes('drain'))).toBe(true);
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });

  it('cancels an in-flight ACP cron run via cancelTask and marks TaskLedger cancelled', async () => {
    const home = createTempHome();
    new BotRegistry(home).createBot({ id: 'xbot', name: 'Cancel Bot' });
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter('xbot', 'fs-x');
    channelManager.register(feishu.adapter);

    const started = createDeferred<void>();
    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      runEphemeralAcp: async (opts) => {
        started.resolve();
        return await new Promise<EphemeralAcpPromptResult>((_res, rej) => {
          opts.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted by signal');
              err.name = 'AbortError';
              rej(err);
            },
            { once: true },
          );
        });
      },
    });

    try {
      const job = scheduler.createJob('xbot', {
        name: 'Long Job',
        schedule: '0 9 * * *',
        prompt: 'take forever',
        channelId: 'fs-x',
        chatId: 'oc_x',
      });

      const runPromise = scheduler.runJobNow('xbot', job.id);
      await started.promise;

      const active = await waitFor(() => {
        const list = sessionStore.getStore('xbot').listTaskRuns({ activeOnly: true, kind: 'cron' });
        return list[0];
      });

      expect(scheduler.cancelTask('xbot', 'nonexistent')).toBe(false);
      expect(scheduler.cancelTask('xbot', active.taskId)).toBe(true);
      expect(scheduler.cancelTask('xbot', active.taskId)).toBe(false);

      const outcome = await runPromise;
      expect(outcome.status).toBe('error');
      expect(outcome.delivered).toBe(false);

      const finished = sessionStore.getStore('xbot').getTaskRun(active.taskId);
      expect(finished?.status).toBe('cancelled');
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });
});

describe('v0.3 WebhookService ACP runner, 503 drain guard, TaskLedger, and cancel', () => {
  function setupWebhookBot(home: string, secret = 'top-secret-token') {
    const registry = new BotRegistry(home);
    const bot = registry.createBot({ id: 'wbot', name: 'Webhook Bot', defaultModel: 'gemini-4-neon' });
    registry.updateBot(bot.id, (current) => ({
      ...current,
      webhooks: [
        {
          id: 'acp-hook',
          name: 'ACP Hook',
          enabled: true,
          secret,
          authMode: 'either',
          action: 'prompt',
          executionMode: 'acp',
          promptTemplate: 'Event={{event}} Subject={{subject}} Body={{payload}}',
          model: 'gemini-4-neon',
          targetChannelId: 'fs-w',
          targetChatId: 'oc_w',
          targetChatType: 'p2p',
          maxPayloadChars: 4000,
        },
        {
          id: 'headless-hook',
          name: 'Headless Hook',
          enabled: true,
          secret,
          authMode: 'bearer',
          action: 'prompt',
          executionMode: 'headless',
          promptTemplate: '{{payload}}',
          targetChannelId: 'fs-w',
          targetChatId: 'oc_w',
          targetChatType: 'p2p',
          maxPayloadChars: 4000,
        },
        {
          id: 'text-hook',
          name: 'Text Hook',
          enabled: true,
          secret,
          authMode: 'github-hmac',
          action: 'text',
          executionMode: 'acp',
          promptTemplate: '{{subject}}: {{payload}}',
          targetChannelId: 'fs-w',
          targetChatId: 'oc_w',
          targetChatType: 'p2p',
          maxPayloadChars: 4000,
        },
      ],
    }));
    return { botId: bot.id, secret };
  }

  it('runs acp vs headless webhook actions, preserves auth & [NO_ALERT], and records TaskLedger', async () => {
    const home = createTempHome();
    const { botId, secret } = setupWebhookBot(home);
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter(botId, 'fs-w');
    channelManager.register(feishu.adapter);

    const modelRouter = new ModelRouter({ fetchUsage: async () => makeFakeUsage() });
    const acpCalls: EphemeralAcpPromptOptions[] = [];
    const headlessCalls: string[] = [];
    let nextAcpText = 'Webhook summary ok';

    const service = new WebhookService({
      customHome: home,
      sessionStore,
      channelManager,
      modelRouter,
      runEphemeralAcp: async (opts) => {
        acpCalls.push(opts);
        return makeAcpResult({ text: nextAcpText });
      },
      runPrompt: async (opts) => {
        headlessCalls.push(opts.prompt);
        return 'headless webhook ok';
      },
    });

    try {
      // 1. Invalid auth rejected
      await expect(
        service.trigger(botId, 'acp-hook', Buffer.from('{}'), { authorization: 'Bearer bad' }),
      ).rejects.toMatchObject({ statusCode: 401 });

      // 2. ACP webhook
      const body = Buffer.from(JSON.stringify({ event: 'ci.fail', subject: 'Build #9', body: 'boom' }));
      const acpRes = await service.trigger(botId, 'acp-hook', body, {
        authorization: `Bearer ${secret}`,
      });
      expect(acpRes.ok).toBe(true);
      expect(acpRes.status).toBe('ok');
      expect(acpRes.delivered).toBe(true);
      expect(acpCalls).toHaveLength(1);
      expect(acpCalls[0].entrypoint).toBe('webhook');
      expect(acpCalls[0].model).toBe('gemini-4-neon');
      expect(acpCalls[0].modelRouter).toBe(modelRouter);

      // 3. ACP [NO_ALERT] suppression
      nextAcpText = '[NO_ALERT]';
      const quietRes = await service.trigger(botId, 'acp-hook', body, {
        authorization: `Bearer ${secret}`,
      });
      expect(quietRes.status).toBe('suppressed');
      expect(quietRes.delivered).toBe(false);
      expect(feishu.statusCards).toHaveLength(1);

      // 4. Headless webhook does NOT call ACP runner
      const hRes = await service.trigger(botId, 'headless-hook', Buffer.from('raw-event'), {
        authorization: `Bearer ${secret}`,
      });
      expect(hRes.status).toBe('ok');
      expect(acpCalls).toHaveLength(2);
      expect(headlessCalls).toEqual(['raw-event']);

      // 5. Text webhook with github-hmac
      const textBody = Buffer.from(JSON.stringify({ subject: 'Ping', body: 'Pong' }));
      const sig = `sha256=${createHmac('sha256', secret).update(textBody).digest('hex')}`;
      const tRes = await service.trigger(botId, 'text-hook', textBody, {
        'x-hub-signature-256': sig,
      });
      expect(tRes.status).toBe('ok');
      expect(tRes.delivered).toBe(true);

      const tasks = sessionStore.getStore(botId).listTaskRuns({ kind: 'webhook' });
      expect(tasks).toHaveLength(4);
      expect(tasks.every((t) => t.status === 'succeeded')).toBe(true);
      const acpTask = tasks.find((t) => t.sessionId === 'acp_sess_001');
      expect(acpTask?.actualModel).toBe('gemini-4-helium');
      expect(acpTask?.fallbackReason).toBe('rate_limit: 429 too many requests');
      expect(acpTask?.toolCallsCount).toBe(3);
      expect(acpTask?.durationMs).toBe(420);
    } finally {
      sessionStore.closeAll();
    }
  });

  it('rejects webhooks with HTTP 503 during drain without poisoning X-Request-ID dedup', async () => {
    const home = createTempHome();
    const { botId, secret } = setupWebhookBot(home);
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter(botId, 'fs-w');
    channelManager.register(feishu.adapter);

    let draining = true;
    const toggleDrainer = {
      isDraining: () => draining,
      track: async <T>(_label: string, fn: () => Promise<T>) => {
        if (draining) throw new DrainInProgressError('draining', _label);
        return await fn();
      },
    } as unknown as GatewayDrainer;

    let acpCalls = 0;
    const service = new WebhookService({
      customHome: home,
      sessionStore,
      channelManager,
      drainer: toggleDrainer,
      runEphemeralAcp: async () => {
        acpCalls += 1;
        return makeAcpResult();
      },
    });

    try {
      const payload = Buffer.from(JSON.stringify({ subject: 'Retry me', body: 'hello' }));
      const headers = {
        authorization: `Bearer ${secret}`,
        'x-request-id': 'drain-req-1',
      };

      // During drain -> 503, AI not run, no webhook_runs row, dedup NOT poisoned
      await expect(service.trigger(botId, 'acp-hook', payload, headers)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof WebhookHttpError &&
          err.statusCode === 503 &&
          err.message.includes('draining'),
      );
      expect(acpCalls).toBe(0);
      expect(sessionStore.getStore(botId).listWebhookRuns('acp-hook')).toHaveLength(0);
      expect(sessionStore.getStore(botId).listTaskRuns({ kind: 'webhook' })).toHaveLength(0);

      // Once drain ends, retry with the SAME X-Request-ID succeeds cleanly
      draining = false;
      const retryRes = await service.trigger(botId, 'acp-hook', payload, headers);
      expect(retryRes.status).toBe('ok');
      expect(retryRes.delivered).toBe(true);
      expect(acpCalls).toBe(1);

      // Subsequent duplicate IS suppressed
      const dupRes = await service.trigger(botId, 'acp-hook', payload, headers);
      expect(dupRes.status).toBe('suppressed');
      expect(dupRes.delivered).toBe(false);
      expect(acpCalls).toBe(1);

      // Also verify real GatewayDrainer mid-flight race throws 503 and clears dedup
      const realDrainer = new GatewayDrainer();
      await realDrainer.beginDrain(50);
      const raceService = new WebhookService({
        customHome: home,
        sessionStore,
        channelManager,
        drainer: realDrainer,
        runEphemeralAcp: async () => makeAcpResult(),
      });
      await expect(
        raceService.trigger(botId, 'acp-hook', payload, {
          authorization: `Bearer ${secret}`,
          'x-request-id': 'real-drain-req',
        }),
      ).rejects.toMatchObject({ statusCode: 503 });
    } finally {
      sessionStore.closeAll();
    }
  });

  it('clears dedup key if DrainInProgressError occurs inside drainer.track', async () => {
    const home = createTempHome();
    const { botId, secret } = setupWebhookBot(home);
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter(botId, 'fs-w');
    channelManager.register(feishu.adapter);

    let throwDrainOnTrack = true;
    const raceDrainer = {
      isDraining: () => false,
      track: async <T>(label: string, fn: () => Promise<T>) => {
        if (throwDrainOnTrack) {
          throw new DrainInProgressError('draining', label);
        }
        return await fn();
      },
    } as unknown as GatewayDrainer;

    const service = new WebhookService({
      customHome: home,
      sessionStore,
      channelManager,
      drainer: raceDrainer,
      runEphemeralAcp: async () => makeAcpResult(),
    });

    try {
      const payload = Buffer.from(JSON.stringify({ subject: 'Race', body: 'test' }));
      const headers = {
        authorization: `Bearer ${secret}`,
        'x-request-id': 'race-req-1',
      };

      await expect(service.trigger(botId, 'acp-hook', payload, headers)).rejects.toMatchObject({
        statusCode: 503,
      });
      expect(sessionStore.getStore(botId).listTaskRuns({ kind: 'webhook' })[0]?.status).toBe(
        'interrupted',
      );

      // Retry with same X-Request-ID must NOT be deduplicated
      throwDrainOnTrack = false;
      const retry = await service.trigger(botId, 'acp-hook', payload, headers);
      expect(retry.status).toBe('ok');
      expect(retry.delivered).toBe(true);
    } finally {
      sessionStore.closeAll();
    }
  });

  it('cancels an in-flight ACP webhook run via cancelTask and marks TaskLedger cancelled', async () => {
    const home = createTempHome();
    const { botId, secret } = setupWebhookBot(home);
    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter(botId, 'fs-w');
    channelManager.register(feishu.adapter);

    const started = createDeferred<void>();
    const service = new WebhookService({
      customHome: home,
      sessionStore,
      channelManager,
      runEphemeralAcp: async (opts) => {
        started.resolve();
        return await new Promise<EphemeralAcpPromptResult>((_res, rej) => {
          opts.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('webhook aborted');
              err.name = 'AbortError';
              rej(err);
            },
            { once: true },
          );
        });
      },
    });

    try {
      const triggerPromise = service.trigger(botId, 'acp-hook', Buffer.from('{"subject":"Slow"}'), {
        authorization: `Bearer ${secret}`,
      });
      await started.promise;

      const active = await waitFor(() => {
        const list = sessionStore.getStore(botId).listTaskRuns({ activeOnly: true, kind: 'webhook' });
        return list[0];
      });

      expect(service.cancelTask(botId, 'missing')).toBe(false);
      expect(service.cancelTask(botId, active.taskId)).toBe(true);
      expect(service.cancelTask(botId, active.taskId)).toBe(false);

      const res = await triggerPromise;
      expect(res.ok).toBe(false);
      expect(res.status).toBe('error');
      expect(res.delivered).toBe(false);
      expect(feishu.statusCards).toHaveLength(0);

      const finished = sessionStore.getStore(botId).getTaskRun(active.taskId);
      expect(finished?.status).toBe('cancelled');
    } finally {
      sessionStore.closeAll();
    }
  });
});
