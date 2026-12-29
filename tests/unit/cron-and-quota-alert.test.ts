import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import {
  buildCronListCard,
  buildQuotaAlertCard,
  buildQuotaConfigCard,
} from '../../src/channels/feishu/feishu-cards.js';
import { initHomeStorage } from '../../src/config/store.js';
import type { AgyUsageResult } from '../../src/runtime/usage-fetcher.js';
import {
  getNextRunAt,
  matchesCron,
  parseCronExpression,
  validateCronExpression,
} from '../../src/scheduler/cron-expr.js';
import { SchedulerService } from '../../src/scheduler/cron-service.js';
import {
  commitQuotaAlertFindings,
  evaluateQuotaAlerts,
} from '../../src/scheduler/quota-monitor.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import {
  CommandRouter,
  isBypassCommand,
  parseCronAddArgs,
  parseQuotaSetArgs,
} from '../../src/semantic/command-router.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import type { DeliveryTarget, InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeUsage(opts: {
  geminiWeekly?: number;
  geminiWeeklyReset?: string;
  gemini5h?: number;
  gemini5hReset?: string;
  claudeWeekly?: number;
  claudeWeeklyReset?: string;
}): AgyUsageResult {
  return {
    status: 'SUCCESS',
    groups: [
      {
        name: 'Gemini Models',
        description: 'Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen',
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remaining_fraction: opts.geminiWeekly ?? 0.61,
            reset_time: opts.geminiWeeklyReset ?? '2026-12-20T02:19:13Z',
          },
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remaining_fraction: opts.gemini5h ?? 0.99,
            reset_time: opts.gemini5hReset ?? '2026-12-18T14:38:56Z',
          },
        ],
      },
      {
        name: 'Claude and GPT models',
        description: 'Models within this group: Claude Opus 5.5',
        buckets: [
          {
            id: '3p-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remaining_fraction: opts.claudeWeekly ?? 1,
            reset_time: opts.claudeWeeklyReset,
          },
        ],
      },
    ],
  };
}

function makeFakeAdapter(botId: string, channelId: string, type = 'feishu') {
  const sentTexts: Array<{ target: DeliveryTarget; text: string }> = [];
  const statusCards: Array<{ target: DeliveryTarget; title: string; markdown: string }> = [];
  const usageCards: Array<{ target: DeliveryTarget; usage: AgyUsageResult }> = [];
  const quotaAlertCards: Array<{ target: DeliveryTarget; count: number }> = [];
  const cronListCards: Array<{ target: DeliveryTarget; count: number }> = [];
  const quotaConfigCards: Array<{ target: DeliveryTarget; enabled: boolean }> = [];

  const adapter: ChannelAdapter = {
    channelId,
    botId,
    type,
    start: async () => {},
    stop: async () => {},
    getStatus: () => ({ connected: true, state: 'connected' }),
    openStream: async () => {
      throw new Error('not implemented');
    },
    sendText: async (target, text) => {
      sentTexts.push({ target, text });
      return `msg_${sentTexts.length}`;
    },
    sendApprovalCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateApprovalCard: async () => {},
    sendQuestionCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateQuestionCard: async () => {},
    sendEvolutionProposalCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateEvolutionProposalCard: async () => {},
    sendMenuCard: async () => {},
    sendStatusCard: async (target, title, markdown) => {
      statusCards.push({ target, title, markdown });
    },
    sendUsageCard: async (target, usage) => {
      usageCards.push({ target, usage });
      return { channelId, messageId: `usage_${usageCards.length}`, chatId: target.chatId };
    },
    sendCronListCard: async (target, jobs) => {
      cronListCards.push({ target, count: jobs.length });
      return { channelId, messageId: `cron_${cronListCards.length}`, chatId: target.chatId };
    },
    sendQuotaAlertCard: async (target, findings) => {
      quotaAlertCards.push({ target, count: findings.length });
      return { channelId, messageId: `qalert_${quotaAlertCards.length}`, chatId: target.chatId };
    },
    sendQuotaConfigCard: async (target, config) => {
      quotaConfigCards.push({ target, enabled: config.enabled });
      return { channelId, messageId: `qcfg_${quotaConfigCards.length}`, chatId: target.chatId };
    },
    sendArtifact: async () => {},
  };

  return {
    adapter,
    sentTexts,
    statusCards,
    usageCards,
    quotaAlertCards,
    cronListCards,
    quotaConfigCards,
  };
}

describe('Cron Expression Parser & Timezone Scheduling', () => {
  it('parses standard 5-field expressions, shortcuts, aliases, and computes timezone-aware next run', () => {
    const parsed = parseCronExpression('30 9 * * 1-5');
    expect(parsed.minutes.has(30)).toBe(true);
    expect(parsed.hours.has(9)).toBe(true);
    expect(parsed.daysOfWeek.has(1)).toBe(true);
    expect(parsed.daysOfWeek.has(6)).toBe(false);

    // 2026-12-18 is Friday; 09:00 Asia/Shanghai = 01:00 UTC
    const afterMs = Date.parse('2026-12-18T00:45:00Z'); // 08:45 Asia/Shanghai
    const nextMs = getNextRunAt('30 9 * * 1-5', afterMs, 'Asia/Shanghai');
    expect(nextMs).toBe(Date.parse('2026-12-18T01:30:00Z')); // 09:30 Asia/Shanghai

    // After Friday 09:30 Asia/Shanghai, next weekday run is Monday 2026-12-21 09:30 Asia/Shanghai
    const nextMonday = getNextRunAt('30 9 * * 1-5', nextMs!, 'Asia/Shanghai');
    expect(nextMonday).toBe(Date.parse('2026-12-21T01:30:00Z'));

    // Shortcuts & Sunday = 7 alias
    expect(matchesCron(parseCronExpression('@daily'), new Date('2026-12-19T16:00:00Z'), 'Asia/Shanghai')).toBe(true);
    expect(parseCronExpression('0 10 * * 7').daysOfWeek.has(0)).toBe(true);
    expect(parseCronExpression('0 10 * JAN MON-WED').months.has(1)).toBe(true);

    // Validation errors
    expect(() => validateCronExpression('invalid cron')).toThrow();
    expect(() => validateCronExpression('60 * * * *')).toThrow();
    expect(() => validateCronExpression('0 9 * * *', 'Mars/Phobos')).toThrow();
  });
});

describe('Quota Alert State Machine', () => {
  it('triggers low/critical escalation with per-cycle deduplication and pre-reset surplus reminders', () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-quota-eval-'));
    tempDirs.push(home);
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'qbot', name: 'Quota Bot' });
    const sessionStore = new SessionStore(home);

    try {
      const store = sessionStore.getStore('qbot');
      const config = {
        enabled: true,
        checkIntervalMinutes: 30,
        lowThresholdPct: 20,
        criticalThresholdPct: 10,
        preResetHours: 24,
        preResetMinRemainingPct: 30,
        monitorWindows: ['weekly' as const],
      };

      const now = new Date('2026-12-19T10:19:13Z'); // 16 hours before 2026-12-20T02:19:13Z

      // 1. Pre-reset surplus triggers when 16h left and 61% remaining
      const surplusUsage = makeUsage({ geminiWeekly: 0.61 });
      const f1 = evaluateQuotaAlerts(surplusUsage, config, store, { now });
      expect(f1).toHaveLength(1);
      expect(f1[0].kind).toBe('pre_reset_surplus');
      commitQuotaAlertFindings(f1, store, now.getTime());

      // Same reset cycle -> deduplicated (no duplicate reminder)
      const f1Again = evaluateQuotaAlerts(surplusUsage, config, store, { now });
      expect(f1Again).toHaveLength(0);

      // 2. Drop to 18% -> triggers low alert once
      const lowUsage = makeUsage({ geminiWeekly: 0.18 });
      const f2 = evaluateQuotaAlerts(lowUsage, config, store, { now });
      expect(f2).toHaveLength(1);
      expect(f2[0].kind).toBe('low');
      commitQuotaAlertFindings(f2, store, now.getTime());

      // Still 15% (same cycle, still low) -> deduplicated
      expect(evaluateQuotaAlerts(makeUsage({ geminiWeekly: 0.15 }), config, store, { now })).toHaveLength(0);

      // 3. Drop to 8% -> escalates to critical once
      const critUsage = makeUsage({ geminiWeekly: 0.08 });
      const f3 = evaluateQuotaAlerts(critUsage, config, store, { now });
      expect(f3).toHaveLength(1);
      expect(f3[0].kind).toBe('critical');
      commitQuotaAlertFindings(f3, store, now.getTime());

      // Still 5% -> already alerted critical this cycle
      expect(evaluateQuotaAlerts(makeUsage({ geminiWeekly: 0.05 }), config, store, { now })).toHaveLength(0);

      // 4. New reset cycle -> alerts again when low
      const nextCycleLow = makeUsage({
        geminiWeekly: 0.18,
        geminiWeeklyReset: '2026-12-27T02:19:13Z',
      });
      const f4 = evaluateQuotaAlerts(nextCycleLow, config, store, {
        now: new Date('2026-12-21T00:00:00Z'),
      });
      expect(f4).toHaveLength(1);
      expect(f4[0].kind).toBe('low');
    } finally {
      sessionStore.closeAll();
    }
  });
});

describe('SchedulerService, /cron & /quota Commands, and Card 2.0 Builders', () => {
  it('runs due cron jobs, delivers results, tracks history, and triggers periodic quota alerts', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agy-bot-sched-'));
    tempDirs.push(home);
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'sbot', name: 'Sched Bot', defaultModel: 'gemini-4-neon-high' });

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter('sbot', 'fs-1', 'feishu');
    channelManager.register(feishu.adapter);

    // Seed an active Feishu session so auto-routing can resolve a target chat
    sessionStore.saveSession('sbot', {
      chatKey: 'fs-1:p2p:oc_owner',
      channelId: 'fs-1',
      agySessionId: 'sess_1',
    });

    let currentNowMs = Date.parse('2026-12-19T00:59:00Z'); // 08:59 Asia/Shanghai
    const promptCalls: Array<{ botId: string; prompt: string; model?: string }> = [];

    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      now: () => currentNowMs,
      fetchUsage: async () => makeUsage({ geminiWeekly: 0.61, geminiWeeklyReset: '2026-12-19T12:00:00Z' }),
      runPrompt: async (opts) => {
        promptCalls.push({ botId: opts.botId, prompt: opts.prompt, model: opts.model });
        return '今日巡检正常，所有服务在线。';
      },
    });

    try {
      const promptJob = scheduler.createJob('sbot', {
        name: '每日巡检',
        schedule: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        jobType: 'prompt',
        prompt: '检查服务状态',
        model: 'gemini-4-hydrogen-medium',
        channelId: 'fs-1',
        chatId: 'oc_owner',
      });
      const usageJob = scheduler.createJob('sbot', {
        name: '额度播报',
        schedule: '0 9 * * *',
        timezone: 'Asia/Shanghai',
        jobType: 'usage_report',
        prompt: '每日额度',
        channelId: 'fs-1',
        chatId: 'oc_owner',
      });

      // Enable quota alert (auto-route to Feishu session)
      scheduler.updateQuotaAlertConfig('sbot', {
        enabled: true,
        preResetHours: 24,
        preResetMinRemainingPct: 30,
      });

      // At 08:59 -> cron jobs not due yet, but initial quota check runs and sends surplus card!
      const t1 = await scheduler.tick();
      expect(t1.jobsTriggered).toBe(0);
      expect(t1.quotaChecksRun).toBe(1);
      expect(feishu.quotaAlertCards).toHaveLength(1);

      // Advance clock to 09:00 Asia/Shanghai -> both cron jobs trigger
      currentNowMs = Date.parse('2026-12-19T01:00:00Z');
      const t2 = await scheduler.tick();
      expect(t2.jobsTriggered).toBe(2);
      expect(promptCalls).toEqual([
        { botId: 'sbot', prompt: '检查服务状态', model: 'gemini-4-hydrogen-medium' },
      ]);
      expect(feishu.statusCards).toHaveLength(1);
      expect(feishu.statusCards[0].title).toContain('每日巡检');
      expect(feishu.usageCards).toHaveLength(1);

      // Verify run history & nextRunAt advancement
      const { runs } = scheduler.listJobRuns('sbot', promptJob.id);
      expect(runs).toHaveLength(1);
      expect(runs[0].status).toBe('ok');

      // Pause & resume via 1-based index
      const paused = scheduler.setJobEnabled('sbot', '2', false);
      expect(paused.id).toBe(usageJob.id);
      expect(paused.enabled).toBe(false);

      // Build Feishu Card 2.0 payloads and verify schema 2.0 validity
      const cronCard = JSON.parse(buildCronListCard(scheduler.listJobs('sbot'), 'Sched Bot'));
      expect(cronCard.schema).toBe('2.0');
      expect(cronCard.header.title.content).toContain('定时任务');

      const alertCard = JSON.parse(
        buildQuotaAlertCard(
          [
            {
              kind: 'pre_reset_surplus',
              groupName: 'Gemini Models',
              bucketId: 'gemini-weekly',
              bucketLabel: '每周额度',
              window: 'weekly',
              remainingPct: 61,
              resetPrimary: '11小时后刷新',
              resetSecondary: '12-19 20:00',
              alertKey: 'prereset:Gemini Models:gemini-weekly',
            },
          ],
          makeUsage({ geminiWeekly: 0.61 }),
        ),
      );
      expect(alertCard.schema).toBe('2.0');
      expect(alertCard.header.template).toBe('blue');

      const cfgCard = JSON.parse(
        buildQuotaConfigCard(scheduler.getQuotaAlertConfig('sbot'), 'Sched Bot'),
      );
      expect(cfgCard.schema).toBe('2.0');
      expect(cfgCard.header.text_tag_list[0].text.content).toBe('已开启');
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });

  it('parses /cron add and /quota set arguments and executes IM slash commands', async () => {
    expect(isBypassCommand('/cron list')).toBe(true);
    expect(isBypassCommand('/quota on')).toBe(true);

    expect(
      parseCronAddArgs(
        '0 9 * * 1-5 --model=gemini-4-hydrogen-medium --name="工作日早报" --tz=Asia/Shanghai 整理待办',
      ),
    ).toEqual({
      schedule: '0 9 * * 1-5',
      jobType: 'prompt',
      model: 'gemini-4-hydrogen-medium',
      name: '工作日早报',
      timezone: 'Asia/Shanghai',
      prompt: '整理待办',
    });

    expect(parseCronAddArgs('@daily --type=usage 每日额度')).toEqual({
      schedule: '@daily',
      jobType: 'usage_report',
      model: undefined,
      name: undefined,
      timezone: undefined,
      prompt: '每日额度',
    });

    expect(parseQuotaSetArgs('low=15 critical=5 prereset=12 minpct=40 interval=60 windows=weekly,5h')).toEqual({
      lowThresholdPct: 15,
      criticalThresholdPct: 5,
      preResetHours: 12,
      preResetMinRemainingPct: 40,
      checkIntervalMinutes: 60,
      monitorWindows: ['weekly', '5h'],
    });

    const home = mkdtempSync(join(tmpdir(), 'agy-bot-cmd-cron-'));
    tempDirs.push(home);
    initHomeStorage(home);
    const cmdRegistry = new BotRegistry(home);
    cmdRegistry.createBot({ id: 'cbot', name: 'Cmd Bot' });
    cmdRegistry.addChannel('cbot', {
      id: 'fs-cmd',
      type: 'feishu',
      enabled: true,
      appId: 'cli_cmd',
      appSecret: 'sec_cmd',
      domain: 'feishu',
      access: {
        dmPolicy: 'allowlist',
        allowedUsers: ['ou_1'],
        groupPolicy: 'disabled',
        allowedGroups: [],
      },
      ux: {
        enableLiveCot: false,
        enableSlashPanelSync: false,
        showToolDetails: false,
      },
    });

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeFakeAdapter('cbot', 'fs-cmd', 'feishu');
    channelManager.register(feishu.adapter);

    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      fetchUsage: async () => makeUsage({ geminiWeekly: 0.12 }),
    });

    const router = new CommandRouter({
      customHome: home,
      runtimePool: {} as never,
      sessionStore,
      dispatcher: new BusyTurnDispatcher(),
      scheduler,
    });

    const target: DeliveryTarget = {
      channelId: 'fs-cmd',
      channelType: 'feishu',
      chatId: 'oc_cmd',
      chatType: 'p2p',
      chatKey: 'fs-cmd:p2p:oc_cmd',
    };
    const sendCmd = async (text: string) => {
      const msg: InboundMessage = {
        eventId: 'e1',
        messageId: 'm1',
        channelId: 'fs-cmd',
        channelType: 'feishu',
        chatId: 'oc_cmd',
        chatType: 'p2p',
        senderId: 'ou_1',
        text,
        mentionsBot: true,
        attachments: [],
        receivedAt: Date.now(),
        target,
      };
      return await router.handleTextCommand(feishu.adapter, msg, async () => ({
        sessionId: 's1',
        configOptions: [],
      }));
    };

    try {
      expect(await sendCmd('/cron add 30 8 * * * --type=text 喝杯水')).toBe(true);
      expect(feishu.sentTexts.at(-1)?.text).toContain('已创建定时任务');

      expect(await sendCmd('/cron list')).toBe(true);
      expect(feishu.cronListCards).toHaveLength(1);
      expect(feishu.cronListCards[0].count).toBe(1);

      expect(await sendCmd('/cron run 1')).toBe(true);
      expect(feishu.statusCards.some((c) => c.markdown.includes('喝杯水'))).toBe(true);

      expect(await sendCmd('/quota on')).toBe(true);
      expect(feishu.quotaConfigCards.at(-1)?.enabled).toBe(true);
      expect(scheduler.getQuotaAlertConfig('cbot').targetChatId).toBe('oc_cmd');

      expect(await sendCmd('/quota set low=25 prereset=18')).toBe(true);
      expect(scheduler.getQuotaAlertConfig('cbot').lowThresholdPct).toBe(25);
      expect(scheduler.getQuotaAlertConfig('cbot').preResetHours).toBe(18);

      // /usage alert check routes to quota check and triggers low alert card (12% <= 25%)
      expect(await sendCmd('/usage alert check')).toBe(true);
      expect(feishu.quotaAlertCards).toHaveLength(1);
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });
});
