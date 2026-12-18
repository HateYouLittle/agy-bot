import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BotRegistry } from '../../src/bots/bot-registry.js';
import {
  auditBotSkills,
  detectSkillNamesFromToolEvent,
  formatSkillAuditMarkdown,
} from '../../src/bots/skill-auditor.js';
import { formatDoctorReport, isNodeVersionSupported, runDoctorChecks } from '../../src/cli/doctor.js';
import { renderLaunchdPlist, renderSystemdUnit } from '../../src/cli/service.js';
import { getBotPaths, getHomePaths } from '../../src/config/paths.js';
import { initHomeStorage } from '../../src/config/store.js';
import { SchedulerService, shouldSuppressCronOutput } from '../../src/scheduler/cron-service.js';
import { BusyTurnDispatcher } from '../../src/semantic/busy-dispatcher.js';
import { ChannelManager, type ChannelAdapter } from '../../src/semantic/channel-adapter.js';
import { CommandRouter, parseCronAddArgs } from '../../src/semantic/command-router.js';
import { SessionStore } from '../../src/semantic/session-store.js';
import { buildInboundPromptBlocks } from '../../src/semantic/turn-coordinator.js';
import type { DeliveryTarget, InboundMessage } from '../../src/semantic/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeAdapter(botId: string, channelId: string, failOnce = false) {
  let sendAttempts = 0;
  const statusCards: Array<{ target: DeliveryTarget; title: string; markdown: string; messageId: string }> = [];

  const adapter: ChannelAdapter = {
    channelId,
    botId,
    type: 'feishu',
    start: async () => {},
    stop: async () => {},
    getStatus: () => ({ connected: true, state: 'connected' }),
    openStream: async () => {
      throw new Error('not implemented');
    },
    sendText: async () => 'msg_txt',
    sendApprovalCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateApprovalCard: async () => {},
    sendQuestionCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateQuestionCard: async () => {},
    sendEvolutionProposalCard: async () => ({ channelId, messageId: 'm', chatId: 'c' }),
    updateEvolutionProposalCard: async () => {},
    sendMenuCard: async () => {},
    sendStatusCard: async (target, title, markdown) => {
      sendAttempts += 1;
      if (failOnce && sendAttempts === 1) {
        throw new Error('transient network timeout');
      }
      const messageId = `om_card_${statusCards.length + 1}`;
      statusCards.push({ target, title, markdown, messageId });
      return messageId;
    },
    sendArtifact: async () => {},
  };

  return { adapter, statusCards, getSendAttempts: () => sendAttempts };
}

describe('Cron Preflight, Silent Suppression, Delivery Retry & Broadcast Reply Context', () => {
  it('supports preflight gating, silent token suppression, delivery retry, and broadcast reply context injection', async () => {
    expect(shouldSuppressCronOutput('[NO_ALERT]')).toBe(true);
    expect(shouldSuppressCronOutput('NO_ALERT')).toBe(true);
    expect(shouldSuppressCronOutput('All good SKIP_ME', 'SKIP_ME')).toBe(true);
    expect(shouldSuppressCronOutput('Service down!')).toBe(false);

    expect(
      parseCronAddArgs(
        '*/15 * * * * --preflight="git status -s | grep -q ." --silent="[QUIET]" --name=检査脏文件 汇报改动',
      ),
    ).toMatchObject({
      schedule: '*/15 * * * *',
      preflightCmd: 'git status -s | grep -q .',
      silentToken: '[QUIET]',
      name: '检査脏文件',
      prompt: '汇报改动',
    });

    const home = mkdtempSync(join(tmpdir(), 'agy-bot-preflight-'));
    tempDirs.push(home);
    initHomeStorage(home);
    new BotRegistry(home).createBot({ id: 'pbot', name: 'Preflight Bot' });

    const sessionStore = new SessionStore(home);
    const channelManager = new ChannelManager();
    const feishu = makeAdapter('pbot', 'fs-1', true); // fail first delivery attempt to verify retry
    channelManager.register(feishu.adapter);

    const promptInputs: string[] = [];
    let preflightProceed = false;

    const scheduler = new SchedulerService({
      customHome: home,
      sessionStore,
      channelManager,
      deliveryRetryAttempts: 2,
      deliveryRetryDelayMs: 0,
      runPreflight: async () =>
        preflightProceed
          ? { proceed: true, stdout: '3 failed units' }
          : { proceed: false, reason: 'exit 1' },
      runPrompt: async ({ prompt }) => {
        promptInputs.push(prompt);
        if (prompt.includes('SILENT_TEST')) return '[NO_ALERT]';
        return `检测到异常：${prompt}`;
      },
    });

    try {
      const job = scheduler.createJob('pbot', {
        name: '服务异常巡检',
        schedule: '*/10 * * * *',
        jobType: 'prompt',
        prompt: '请分析预检结果：{{preflight}}',
        preflightCmd: 'check-health',
        channelId: 'fs-1',
        chatId: 'oc_1',
      });

      // 1. Preflight fails -> skipped with zero prompt calls and zero messages sent
      const skippedRes = await scheduler.runJobNow('pbot', job.id);
      expect(skippedRes.status).toBe('skipped');
      expect(skippedRes.delivered).toBe(false);
      expect(promptInputs).toHaveLength(0);
      expect(feishu.statusCards).toHaveLength(0);

      // 2. Preflight passes -> prompt interpolates {{preflight}}, delivery retries once and succeeds, broadcast recorded
      preflightProceed = true;
      const okRes = await scheduler.runJobNow('pbot', job.id);
      expect(okRes.status).toBe('ok');
      expect(okRes.delivered).toBe(true);
      expect(feishu.getSendAttempts()).toBe(2);
      expect(okRes.messageId).toBe('om_card_1');
      expect(promptInputs[0]).toContain('3 failed units');

      const store = sessionStore.getStore('pbot');
      const broadcast = store.getBroadcastMessage('om_card_1');
      expect(broadcast).not.toBeNull();
      expect(broadcast?.title).toBe('服务异常巡检');
      expect(broadcast?.summary).toContain('3 failed units');

      // 3. Direct reply to broadcast card injects full broadcast context into ACP prompt blocks
      const replyMsg: InboundMessage = {
        eventId: 'e_reply',
        messageId: 'm_reply',
        channelId: 'fs-1',
        channelType: 'feishu',
        chatId: 'oc_1',
        chatType: 'p2p',
        senderId: 'ou_owner',
        text: '帮我重启那 3 个失败的 unit',
        mentionsBot: true,
        quote: { messageId: 'om_card_1', text: '' },
        attachments: [],
        receivedAt: Date.now(),
        target: {
          channelId: 'fs-1',
          channelType: 'feishu',
          chatId: 'oc_1',
          chatType: 'p2p',
          chatKey: 'fs-1:p2p:oc_1',
        },
      };
      const blocks = buildInboundPromptBlocks(replyMsg, broadcast);
      expect(blocks[0].type).toBe('text');
      if (blocks[0].type === 'text') {
        expect(blocks[0].text).toContain('[回复定时任务广播上下文]');
        expect(blocks[0].text).toContain('服务异常巡检');
        expect(blocks[0].text).toContain('3 failed units');
      }

      // 4. Silent token suppression skips delivery
      const silentJob = scheduler.createJob('pbot', {
        name: '静默测试',
        schedule: '@hourly',
        jobType: 'prompt',
        prompt: 'SILENT_TEST',
        channelId: 'fs-1',
        chatId: 'oc_1',
      });
      const silentRes = await scheduler.runJobNow('pbot', silentJob.id);
      expect(silentRes.status).toBe('skipped');
      expect(silentRes.delivered).toBe(false);
    } finally {
      scheduler.stop();
      sessionStore.closeAll();
    }
  });
});

describe('Skill Usage Telemetry & /skills audit', () => {
  it('detects skill invocations from tool events and audits local/mounted skills', async () => {
    expect(
      detectSkillNamesFromToolEvent(
        {
          Path: '/home/ubuntu/.agy-bot/bots/agy-main/workspace/.agents/skills/opencode-worker/SKILL.md',
          CommandLine: 'bash /home/ubuntu/.agy-bot/shared/skills/deploy-helper/scripts/run.sh',
        },
        [{ path: '/x/.agents/skills/opencode-worker/references/guide.md' }],
      ).sort(),
    ).toEqual(['deploy-helper', 'opencode-worker']);

    const home = mkdtempSync(join(tmpdir(), 'agy-bot-skill-audit-'));
    tempDirs.push(home);
    initHomeStorage(home);
    const registry = new BotRegistry(home);
    registry.createBot({ id: 'skbot', name: 'Skill Bot' });

    const paths = getBotPaths('skbot', home);
    const homePaths = getHomePaths(home);

    // 1. Healthy local skill
    mkdirSync(join(paths.skillsDir, 'healthy-skill'), { recursive: true });
    writeFileSync(
      join(paths.skillsDir, 'healthy-skill', 'SKILL.md'),
      '---\nname: healthy-skill\ndescription: A clean healthy skill\n---\n\nFollow these steps carefully to complete the workflow.\n',
      'utf8',
    );

    // 2. Broken local skill (missing SKILL.md)
    mkdirSync(join(paths.skillsDir, 'broken-skill'), { recursive: true });

    // 3. Warn local skill (mismatched frontmatter name + short body)
    mkdirSync(join(paths.skillsDir, 'mismatch-skill'), { recursive: true });
    writeFileSync(
      join(paths.skillsDir, 'mismatch-skill', 'SKILL.md'),
      '---\nname: wrong-name\n---\nshort\n',
      'utf8',
    );

    // 4. Shared skill shadowed by local + dangling shared mount
    mkdirSync(join(homePaths.sharedSkillsDir, 'healthy-skill'), { recursive: true });
    writeFileSync(
      join(homePaths.sharedSkillsDir, 'healthy-skill', 'SKILL.md'),
      '---\nname: healthy-skill\ndescription: Shared version\n---\nShared instructions long enough to pass body check.\n',
      'utf8',
    );
    registry.updateBot('skbot', (bot) => ({
      ...bot,
      isolation: {
        ...bot.isolation,
        mountedSharedSkills: ['healthy-skill', 'ghost-shared-skill'],
      },
    }));

    const sessionStore = new SessionStore(home);
    try {
      const store = sessionStore.getStore('skbot');
      store.recordSkillUsage('healthy-skill', 'sess_1');
      store.recordSkillUsage('healthy-skill', 'sess_2');
      // Record a stale skill used 45 days ago
      store.recordSkillUsage('mismatch-skill', 'sess_old', Date.now() - 45 * 24 * 60 * 60_000);

      const report = auditBotSkills('skbot', store, { customHome: home });
      expect(report.summary.errors).toBe(2); // broken-skill missing SKILL.md + ghost-shared-skill missing_mount
      expect(report.issues.some((i) => i.code === 'missing_skill_md')).toBe(true);
      expect(report.issues.some((i) => i.code === 'missing_mount')).toBe(true);
      expect(report.issues.some((i) => i.code === 'shadowed_shared')).toBe(true);
      expect(report.issues.some((i) => i.code === 'name_mismatch')).toBe(true);
      expect(report.issues.some((i) => i.code === 'stale_skill')).toBe(true);
      expect(report.skills.find((s) => s.name === 'healthy-skill')?.callCount).toBe(2);

      const md = formatSkillAuditMarkdown(report);
      expect(md).toContain('healthy-skill');
      expect(md).toContain('调用 **2** 次');

      // Exercise /skills audit via CommandRouter
      const feishu = makeAdapter('skbot', 'fs-sk');
      const router = new CommandRouter({
        customHome: home,
        runtimePool: {} as never,
        sessionStore,
        dispatcher: new BusyTurnDispatcher(),
      });
      const target: DeliveryTarget = {
        channelId: 'fs-sk',
        channelType: 'feishu',
        chatId: 'oc_sk',
        chatType: 'p2p',
        chatKey: 'fs-sk:p2p:oc_sk',
      };
      const handled = await router.handleTextCommand(
        feishu.adapter,
        {
          eventId: 'e1',
          messageId: 'm1',
          channelId: 'fs-sk',
          channelType: 'feishu',
          chatId: 'oc_sk',
          chatType: 'p2p',
          senderId: 'ou_1',
          text: '/skills audit',
          mentionsBot: true,
          attachments: [],
          receivedAt: Date.now(),
          target,
        },
        async () => ({ sessionId: 's1', configOptions: [] }),
      );
      expect(handled).toBe(true);
      expect(feishu.statusCards[0]?.title).toContain('技能健康体检');
      expect(feishu.statusCards[0]?.markdown).toContain('ghost-shared-skill');
    } finally {
      sessionStore.closeAll();
    }
  });
});

describe('agy-bot doctor & service templates', () => {
  it('diagnoses environment, .env permissions, channel secrets, and generates service units', async () => {
    expect(isNodeVersionSupported('22.13.0')).toBe(true);
    expect(isNodeVersionSupported('24.1.0')).toBe(true);
    expect(isNodeVersionSupported('22.12.9')).toBe(false);
    expect(isNodeVersionSupported('20.18.0')).toBe(false);

    const home = mkdtempSync(join(tmpdir(), 'agy-bot-doctor-'));
    tempDirs.push(home);
    initHomeStorage(home);

    const envFile = join(home, '.env');
    writeFileSync(envFile, 'TEST_FS_APP_ID=cli_demo\nTEST_FS_SECRET=sec_demo\n', 'utf8');
    chmodSync(envFile, 0o644); // intentionally loose to verify warning

    const registry = new BotRegistry(home);
    registry.createBot({ id: 'dbot', name: 'Doctor Bot' });
    registry.addChannel('dbot', {
      id: 'fs-doc',
      type: 'feishu',
      enabled: true,
      appId: 'env:TEST_FS_APP_ID',
      appSecret: 'env:TEST_FS_SECRET',
      domain: 'feishu',
      access: {
        dmPolicy: 'open',
        allowedUsers: [],
        groupPolicy: 'disabled',
        allowedGroups: [],
      },
      ux: { enableLiveCot: true, enableSlashPanelSync: true, showToolDetails: true },
    });

    const report = await runDoctorChecks({
      customHome: home,
      skipLiveGateway: true,
      skipAgyProbe: true,
      skipServiceProbe: true,
    });
    expect(report.ok).toBe(true);
    expect(report.checks.some((c) => c.name === '.env file permissions' && c.status === 'warn')).toBe(true);
    expect(report.checks.some((c) => c.name.includes('fs-doc') && c.status === 'warn')).toBe(true);

    const formatted = formatDoctorReport(report);
    expect(formatted).toContain('agy-bot doctor');
    expect(formatted).not.toContain('sec_demo'); // never leak secret values!

    const systemdUnit = renderSystemdUnit({
      nodeBin: '/usr/bin/node',
      cliEntry: '/opt/agy-bot/dist/bin/agy-bot.js',
      homeDir: '/home/u/.agy-bot',
      pathEnv: '/usr/local/bin:/usr/bin',
    });
    expect(systemdUnit).toContain('ExecStart=/usr/bin/node /opt/agy-bot/dist/bin/agy-bot.js --home /home/u/.agy-bot start');
    expect(systemdUnit).toContain('Restart=on-failure');

    const plist = renderLaunchdPlist({
      nodeBin: '/opt/homebrew/bin/node',
      cliEntry: '/opt/agy-bot/dist/bin/agy-bot.js',
      homeDir: '/Users/u/.agy-bot',
    });
    expect(plist).toContain('com.agy-bot.gateway');
    expect(plist).toContain('<key>KeepAlive</key>');
  });
});
