import { Command } from 'commander';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import { SharedPoolManager } from '../bots/shared-pool.js';
import { auditBotSkills, formatSkillAuditMarkdown } from '../bots/skill-auditor.js';
import { detectAgyBinary, getBotPaths, getHomePaths } from '../config/paths.js';
import { initHomeStorage, loadGlobalConfig } from '../config/store.js';
import { EvolutionEngine } from '../evolution/evolution-engine.js';
import { ProposalManager } from '../evolution/proposal-manager.js';
import { AgyBotGateway } from '../gateway/daemon.js';
import { BotSqliteStore, type CronJobType } from '../memory/sqlite-store.js';
import { formatScheduledTime } from '../scheduler/cron-expr.js';
import {
  formatQuotaAlertConfigMarkdown,
  SchedulerService,
} from '../scheduler/cron-service.js';
import { formatQuotaAlertMarkdown } from '../scheduler/quota-monitor.js';
import { ChannelManager } from '../semantic/channel-adapter.js';
import { SessionStore } from '../semantic/session-store.js';
import { formatDoctorReport, runDoctorChecks } from './doctor.js';
import { runBotOnboardWizard, triggerGatewayReload } from './onboard.js';
import {
  controlBackgroundService,
  installBackgroundService,
  uninstallBackgroundService,
} from './service.js';
import { runInteractiveSetupMenu } from './setup-menu.js';
import { runWeixinChannelBinding } from './weixin-bind.js';

export function buildCli(): Command {
  const program = new Command();
  program
    .name('agy-bot')
    .description('Multi-bot, multi-channel, self-evolving IM agent platform built on agy CLI')
    .version('0.1.0')
    .option('--home <dir>', 'Override AGY_BOT_HOME directory');

  const homeOf = () => program.opts<{ home?: string }>().home;

  const startGateway = async () => {
    initHomeStorage(homeOf());
    const gateway = new AgyBotGateway({ customHome: homeOf() });
    await gateway.start();

    const shutdown = async () => {
      console.log('\n[agy-bot] Shutting down...');
      await gateway.stop();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  };

  const printStatus = async () => {
    const cfg = loadGlobalConfig(homeOf());
    const url = `http://${cfg.controlPlane.host}:${cfg.controlPlane.port}/api/v1/status`;
    try {
      const resp = await fetch(url, {
        headers: { authorization: `Bearer ${cfg.controlPlane.token}` },
      });
      const data = await resp.json();
      console.log(JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(
        `Gateway is not reachable at ${url}: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    }
  };

  program.action(async () => {
    await runInteractiveSetupMenu(homeOf());
  });

  program
    .command('setup')
    .description('Interactive setup hub (create bots, bind Feishu QR, edit defaults, hot-reload)')
    .action(async () => {
      await runInteractiveSetupMenu(homeOf());
    });

  program
    .command('new [botId]')
    .description('Quick wizard to create a new bot and bind Feishu via QR scan')
    .action(async (botId?: string) => {
      await runBotOnboardWizard({ initialBotId: botId, customHome: homeOf() });
    });

  program
    .command('init')
    .description('Initialize ~/.agy-bot home directory and detect agy CLI')
    .action(() => {
      const cfg = initHomeStorage(homeOf());
      const paths = getHomePaths(homeOf());
      const agy = detectAgyBinary(cfg.agyBinary);
      console.log(`Initialized agy-bot home at: ${paths.home}`);
      console.log(`Detected agy binary: ${agy}`);
      console.log(`Control Plane configured at: http://${cfg.controlPlane.host}:${cfg.controlPlane.port}`);
    });

  program
    .command('onboard [botId]')
    .description('Interactive wizard to create a bot and bind Feishu via QR scan or credentials')
    .action(async (botId?: string) => {
      await runBotOnboardWizard({ initialBotId: botId, customHome: homeOf() });
    });

  const botCmd = program.command('bot').description('Manage isolated bots');

  botCmd
    .command('onboard [botId]')
    .description('Interactive wizard to create a bot and bind Feishu via QR scan or credentials')
    .action(async (botId?: string) => {
      await runBotOnboardWizard({ initialBotId: botId, customHome: homeOf() });
    });

  botCmd
    .command('create <id>')
    .description('Create a new isolated bot')
    .option('--name <name>', 'Display name')
    .option('--desc <description>', 'Bot description')
    .option('--model <model>', 'Default model ID')
    .option('--mode <mode>', 'Default mode (default|accept-edits|auto|plan)', 'default')
    .option('--governance <mode>', 'Skill governance (approval|auto|manual)', 'approval')
    .action((id: string, opts) => {
      const bot = new BotRegistry(homeOf()).createBot({
        id,
        name: opts.name,
        description: opts.desc,
        defaultModel: opts.model,
        defaultMode: opts.mode,
        skillGovernance: opts.governance,
      });
      console.log(`Created bot "${bot.id}" at ${getBotPaths(bot.id, homeOf()).rootDir}`);
    });

  botCmd
    .command('list')
    .description('List all bots')
    .action(() => {
      const bots = new BotRegistry(homeOf()).listBots();
      if (bots.length === 0) {
        console.log('No bots configured.');
        return;
      }
      for (const b of bots) {
        const chSummary = b.channels.map((c) => `${c.type}:${c.id}${c.enabled ? '' : '(off)'}`).join(', ');
        console.log(`- ${b.id} (${b.name}) | channels=[${chSummary}] | gov=${b.evolution.skillGovernance}`);
      }
    });

  botCmd
    .command('show <id>')
    .description('Show bot configuration')
    .action((id: string) => {
      const bot = new BotRegistry(homeOf()).getBot(id);
      const masked = {
        ...bot,
        channels: bot.channels.map((c) =>
          c.type === 'feishu'
            ? {
                ...c,
                appSecret: c.appSecret.startsWith('env:') ? c.appSecret : '***REDACTED***',
              }
            : {
                ...c,
                botToken: c.botToken.startsWith('env:') ? c.botToken : '***REDACTED***',
              },
        ),
      };
      console.log(JSON.stringify(masked, null, 2));
    });

  botCmd
    .command('set <id>')
    .description('Update persistent default runtime or evolution settings for a bot')
    .option('--model <model>', 'Default model ID')
    .option('--effort <effort>', 'Default effort (low|medium|high|xhigh|max)')
    .option('--mode <mode>', 'Default mode (default|accept-edits|auto|plan)')
    .option('--approval <policy>', 'Tool approval policy (smart|turbo|strict)')
    .option('--governance <mode>', 'Skill evolution governance (approval|auto|manual)')
    .option('--evo-lang <lang>', 'Preferred language for evolution proposals & memory (auto|zh-CN|en|...)')
    .option('--evo-model <model>', 'Model ID for background evolution reflection (auto|<modelId>)')
    .action((id: string, opts) => {
      const updated = new BotRegistry(homeOf()).updateBot(id, (bot) => ({
        ...bot,
        runtime: {
          ...bot.runtime,
          ...(opts.model !== undefined ? { defaultModel: opts.model } : {}),
          ...(opts.effort !== undefined ? { defaultEffort: opts.effort } : {}),
          ...(opts.mode !== undefined ? { defaultMode: opts.mode } : {}),
          ...(opts.approval !== undefined ? { approvalPolicy: opts.approval } : {}),
        },
        evolution: {
          ...bot.evolution,
          ...(opts.governance !== undefined ? { skillGovernance: opts.governance } : {}),
          ...(opts.evoLang !== undefined ? { language: opts.evoLang } : {}),
          ...(opts.evoModel !== undefined ? { reflectionModel: opts.evoModel } : {}),
        },
      }));
      console.log(`Updated defaults for "${id}":`, JSON.stringify({
        runtime: updated.runtime,
        evolution: updated.evolution,
      }, null, 2));
    });

  botCmd
    .command('delete <id>')
    .description('Delete a bot directory permanently')
    .action((id: string) => {
      new BotRegistry(homeOf()).deleteBot(id);
      console.log(`Deleted bot "${id}".`);
    });

  botCmd
    .command('mount <botId>')
    .description('Mount shared pool skills/rules/mcp onto a bot')
    .option('--skill <name...>', 'Shared skill names')
    .option('--rule <name...>', 'Shared rule filenames')
    .option('--mcp <name...>', 'Shared MCP server names')
    .action((botId: string, opts) => {
      const updated = new BotRegistry(homeOf()).mountSharedAssets(botId, {
        skills: opts.skill,
        rules: opts.rule,
        mcp: opts.mcp,
      });
      console.log(`Updated mounts for "${botId}":`, JSON.stringify(updated.isolation, null, 2));
    });

  const channelCmd = botCmd.command('channel').description('Manage IM channel bindings for a bot');

  channelCmd
    .command('add <botId>')
    .description('Attach a Feishu IM channel to a bot')
    .requiredOption('--id <channelId>', 'Unique channel binding id')
    .option('--type <type>', 'Channel type', 'feishu')
    .requiredOption('--app-id <appId>', 'Feishu App ID')
    .requiredOption('--app-secret <appSecret>', 'Feishu App Secret or env:VAR_NAME')
    .option('--domain <domain>', 'feishu or lark', 'feishu')
    .option('--dm-policy <policy>', 'open or allowlist', 'open')
    .option('--allow-user <openId...>', 'Allowed DM open_id list')
    .action((botId: string, opts) => {
      if (opts.type !== 'feishu') {
        throw new Error(`Unsupported channel type: ${opts.type}`);
      }
      const updated = new BotRegistry(homeOf()).addChannel(botId, {
        id: opts.id,
        type: 'feishu',
        enabled: true,
        appId: opts.appId,
        appSecret: opts.appSecret,
        domain: opts.domain,
        access: {
          dmPolicy: opts.dmPolicy,
          allowedUsers: opts.allowUser ?? [],
          groupPolicy: 'mention',
          allowedGroups: [],
        },
        ux: {
          enableLiveCot: true,
          enableSlashPanelSync: true,
          showToolDetails: true,
        },
      });
      console.log(`Attached Feishu channel "${opts.id}" to bot "${updated.id}".`);
    });

  channelCmd
    .command('add-weixin <botId>')
    .description('Bind a Weixin (iLink ClawBot) channel to a bot via terminal QR scan')
    .option('--id <channelId>', 'Channel binding id')
    .option('--dm-policy <policy>', 'open or allowlist', 'allowlist')
    .option('--progress <mode>', 'typing, milestone or off', 'typing')
    .option('--max-chunks <n>', 'Max chunks sent per turn', '3')
    .action(async (botId: string, opts) => {
      const maxChunks = Number(opts.maxChunks);
      if (!Number.isInteger(maxChunks) || maxChunks < 1 || maxChunks > 8) {
        throw new Error('--max-chunks must be an integer between 1 and 8');
      }
      if (opts.dmPolicy !== 'open' && opts.dmPolicy !== 'allowlist') {
        throw new Error('--dm-policy must be "open" or "allowlist"');
      }
      if (!['typing', 'milestone', 'off'].includes(opts.progress)) {
        throw new Error('--progress must be "typing", "milestone" or "off"');
      }
      await runWeixinChannelBinding({
        botId,
        customHome: homeOf(),
        channelId: opts.id,
        dmPolicy: opts.dmPolicy,
        progress: opts.progress,
        maxChunks,
      });
    });

  channelCmd
    .command('qr <botId>')
    .description('Bind a new Feishu app or Weixin iLink ClawBot to an existing bot via QR code scan')
    .option('--type <type>', 'Channel type (feishu|weixin)', 'feishu')
    .action(async (botId: string, opts) => {
      if (opts.type === 'weixin') {
        await runWeixinChannelBinding({ botId, customHome: homeOf() });
        return;
      }
      if (opts.type !== 'feishu') {
        throw new Error(`Unsupported channel type: ${opts.type}`);
      }
      await runBotOnboardWizard({ initialBotId: botId, customHome: homeOf(), qrOnly: true });
    });

  channelCmd
    .command('remove <botId> <channelId>')
    .description('Remove a channel binding from a bot')
    .action((botId: string, channelId: string) => {
      new BotRegistry(homeOf()).removeChannel(botId, channelId);
      console.log(`Removed channel "${channelId}" from bot "${botId}".`);
    });

  const poolCmd = program.command('pool').description('Manage shared skills, rules, and MCP pool');

  poolCmd
    .command('skill-add <sourceDir>')
    .description('Add a skill folder to the shared pool')
    .option('--name <name>', 'Override skill name')
    .action((sourceDir: string, opts) => {
      const name = new SharedPoolManager(homeOf()).addSkill(sourceDir, opts.name);
      console.log(`Added shared skill "${name}".`);
    });

  poolCmd
    .command('skill-list')
    .description('List shared pool skills')
    .action(() => {
      console.log(new SharedPoolManager(homeOf()).listSkills().join('\n') || '(empty)');
    });

  poolCmd
    .command('mcp-add <name> <command> [args...]')
    .description('Register a stdio MCP server in the shared pool')
    .action((name: string, command: string, args: string[]) => {
      new SharedPoolManager(homeOf()).addMcpServer(name, { command, args, env: {} });
      console.log(`Added shared MCP "${name}".`);
    });

  poolCmd
    .command('mcp-list')
    .description('List shared pool MCP servers')
    .action(() => {
      const servers = new SharedPoolManager(homeOf()).listMcpServers();
      console.log(Object.keys(servers).join('\n') || '(empty)');
    });

  const evoCmd = program.command('evolution').description('Inspect and manage bot self-evolution');

  evoCmd
    .command('list <botId>')
    .description('List evolution proposals for a bot')
    .option('--status <status>', 'Filter by status (pending|applied|rejected)')
    .action((botId: string, opts) => {
      const store = BotSqliteStore.forBot(botId, homeOf());
      try {
        const list = store.listProposals(opts.status);
        if (list.length === 0) {
          console.log('No proposals.');
          return;
        }
        for (const p of list) {
          console.log(`[${p.status}] ${p.id} | ${p.targetType}:${p.targetName} | ${p.rationale}`);
        }
      } finally {
        store.close();
      }
    });

  evoCmd
    .command('run <botId>')
    .description('Run offline reflection for a bot now')
    .action(async (botId: string) => {
      const sessionStore = new SessionStore(homeOf());
      const engine = new EvolutionEngine({
        customHome: homeOf(),
        sessionStore,
        channelManager: new ChannelManager(),
      });
      try {
        const res = await engine.runReflection(botId);
        console.log(res);
      } finally {
        engine.stop();
        sessionStore.closeAll();
      }
    });

  evoCmd
    .command('approve <botId> <proposalId>')
    .description('Approve and apply an evolution proposal')
    .action((botId: string, proposalId: string) => {
      const applied = new ProposalManager(homeOf()).applyProposal(botId, proposalId);
      console.log(`Applied proposal ${applied.id} (git=${applied.gitCommit})`);
    });

  evoCmd
    .command('reject <botId> <proposalId>')
    .description('Reject an evolution proposal')
    .action((botId: string, proposalId: string) => {
      const rejected = new ProposalManager(homeOf()).rejectProposal(botId, proposalId);
      console.log(`Rejected proposal ${rejected.id}`);
    });

  evoCmd
    .command('rollback <botId> [refOrSteps]')
    .description('Rollback bot skills/rules/memory via Git')
    .action((botId: string, refOrSteps = '1') => {
      const res = new GitVersioner(botId, homeOf()).rollback(refOrSteps);
      console.log(`Rolled back "${botId}" to ${res.targetSha.slice(0, 7)}`);
    });

  const cronCmd = program.command('cron').description('Manage scheduled cron jobs for a bot');

  cronCmd
    .command('list <botId>')
    .description('List scheduled cron jobs for a bot')
    .action((botId: string) => {
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const jobs = scheduler.listJobs(botId);
        if (jobs.length === 0) {
          console.log('No cron jobs configured.');
          return;
        }
        for (const j of jobs) {
          const state = j.enabled ? 'enabled' : 'paused';
          const next = j.enabled ? formatScheduledTime(j.nextRunAt, j.timezone) : 'paused';
          console.log(
            `[${state}] ${j.id} | ${j.schedule} (${j.timezone}) | ${j.jobType} | next=${next} | ${j.name}`,
          );
        }
      } finally {
        sessionStore.closeAll();
      }
    });

  cronCmd
    .command('add <botId>')
    .description('Create a scheduled cron job for a bot')
    .requiredOption('-s, --schedule <expr>', '5-field cron expression or shortcut (@hourly/@daily/@weekly)')
    .option('-p, --prompt <text>', 'Prompt or reminder text', '')
    .option('--type <type>', 'Job type: prompt | text | usage_report', 'prompt')
    .option('--name <name>', 'Optional display name')
    .option('--model <model>', 'Optional model override for prompt jobs')
    .option('--preflight <cmd>', 'Optional shell preflight command (exit 0 runs job, non-zero skips silently)')
    .option('--silent-token <token>', 'Suppress delivery when model output matches this token (default: [NO_ALERT])')
    .option('--tz <timezone>', 'IANA timezone or "auto"', 'auto')
    .option('--channel <channelId>', 'Target channel ID (optional, auto-routes if omitted)', '')
    .option('--chat <chatId>', 'Target chat ID (optional, auto-routes if omitted)', '')
    .option('--chat-type <chatType>', 'Target chat type: p2p | group', 'p2p')
    .action((botId: string, opts) => {
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const rawType = String(opts.type ?? 'prompt').toLowerCase();
        const jobType: CronJobType =
          rawType === 'usage' || rawType === 'usage_report'
            ? 'usage_report'
            : rawType === 'text'
              ? 'text'
              : 'prompt';
        const created = scheduler.createJob(botId, {
          name: opts.name,
          schedule: opts.schedule,
          timezone: opts.tz,
          jobType,
          prompt: opts.prompt,
          model: opts.model,
          preflightCmd: opts.preflight,
          silentToken: opts.silentToken,
          channelId: opts.channel || '',
          chatId: opts.chat || '',
          chatType: opts.chatType === 'group' ? 'group' : 'p2p',
        });
        console.log(
          `Created cron job ${created.id} (${created.name}) | schedule="${created.schedule}" | next=${formatScheduledTime(created.nextRunAt, created.timezone)}`,
        );
      } finally {
        sessionStore.closeAll();
      }
    });

  cronCmd
    .command('pause <botId> <jobRef>')
    .description('Pause a scheduled cron job')
    .action((botId: string, jobRef: string) => {
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const updated = scheduler.setJobEnabled(botId, jobRef, false);
        console.log(`Paused cron job ${updated.id} (${updated.name})`);
      } finally {
        sessionStore.closeAll();
      }
    });

  cronCmd
    .command('resume <botId> <jobRef>')
    .description('Resume a paused cron job')
    .action((botId: string, jobRef: string) => {
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const updated = scheduler.setJobEnabled(botId, jobRef, true);
        console.log(
          `Resumed cron job ${updated.id} (${updated.name}) | next=${formatScheduledTime(updated.nextRunAt, updated.timezone)}`,
        );
      } finally {
        sessionStore.closeAll();
      }
    });

  cronCmd
    .command('delete <botId> <jobRef>')
    .description('Delete a scheduled cron job')
    .action((botId: string, jobRef: string) => {
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const deleted = scheduler.deleteJob(botId, jobRef);
        console.log(`Deleted cron job ${deleted.id} (${deleted.name})`);
      } finally {
        sessionStore.closeAll();
      }
    });

  cronCmd
    .command('logs <botId> <jobRef>')
    .description('Show recent execution history of a cron job')
    .option('-n, --limit <n>', 'Number of runs to display', '10')
    .action((botId: string, jobRef: string, opts) => {
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const limit = Math.max(1, Number(opts.limit) || 10);
        const { job, runs } = scheduler.listJobRuns(botId, jobRef, limit);
        if (runs.length === 0) {
          console.log(`No runs recorded for ${job.id} (${job.name}).`);
          return;
        }
        for (const r of runs) {
          console.log(
            `[${r.status}] ${formatScheduledTime(r.startedAt, job.timezone)} (${Math.round((r.finishedAt - r.startedAt) / 1000)}s) | ${r.error ?? r.summary ?? ''}`,
          );
        }
      } finally {
        sessionStore.closeAll();
      }
    });

  cronCmd
    .command('run <botId> <jobRef>')
    .description('Trigger a cron job immediately (prefers running gateway for live IM delivery)')
    .action(async (botId: string, jobRef: string) => {
      const cfg = loadGlobalConfig(homeOf());
      if (cfg.controlPlane.enabled) {
        try {
          const resp = await fetch(
            `http://${cfg.controlPlane.host}:${cfg.controlPlane.port}/api/v1/bots/${encodeURIComponent(botId)}/cron/${encodeURIComponent(jobRef)}/run`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${cfg.controlPlane.token}`,
                'content-type': 'application/json',
              },
              body: '{}',
            },
          );
          if (resp.ok) {
            const data = await resp.json();
            console.log(JSON.stringify(data, null, 2));
            return;
          }
        } catch {
          // gateway offline: fall back to local execution
        }
      }
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const outcome = await scheduler.runJobNow(botId, jobRef);
        console.log(JSON.stringify(outcome, null, 2));
        if (outcome.status === 'error') process.exitCode = 1;
      } finally {
        sessionStore.closeAll();
      }
    });

  const quotaCmd = program.command('quota').description('Manage quota alerts and pre-reset reminders');

  quotaCmd
    .command('show <botId>')
    .description('Show quota alert configuration for a bot')
    .action((botId: string) => {
      const bot = new BotRegistry(homeOf()).getBot(botId);
      console.log(formatQuotaAlertConfigMarkdown(bot.quotaAlert));
    });

  quotaCmd
    .command('set <botId>')
    .description('Configure quota alerts and weekly pre-reset surplus reminders')
    .option('--enable', 'Enable quota alerts')
    .option('--disable', 'Disable quota alerts')
    .option('--low <pct>', 'Low quota alert threshold percentage (1-95)')
    .option('--critical <pct>', 'Critical quota alert threshold percentage (1-90)')
    .option('--pre-reset-hours <hours>', 'Hours before weekly reset to send surplus reminder (0 to disable)')
    .option('--pre-reset-min-pct <pct>', 'Minimum remaining % required for pre-reset reminder (1-100)')
    .option('--interval <minutes>', 'Check interval in minutes (5-1440)')
    .option('--windows <list>', 'Comma-separated windows to monitor: weekly,5h')
    .option('--channel <channelId>', 'Target channel ID')
    .option('--chat <chatId>', 'Target chat ID')
    .option('--chat-type <type>', 'Target chat type: p2p | group')
    .action((botId: string, opts) => {
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const patch: Record<string, unknown> = {};
        if (opts.enable) patch.enabled = true;
        if (opts.disable) patch.enabled = false;
        if (opts.low !== undefined) patch.lowThresholdPct = Number(opts.low);
        if (opts.critical !== undefined) patch.criticalThresholdPct = Number(opts.critical);
        if (opts.preResetHours !== undefined) patch.preResetHours = Number(opts.preResetHours);
        if (opts.preResetMinPct !== undefined)
          patch.preResetMinRemainingPct = Number(opts.preResetMinPct);
        if (opts.interval !== undefined) patch.checkIntervalMinutes = Number(opts.interval);
        if (opts.windows !== undefined) {
          patch.monitorWindows = String(opts.windows)
            .split(',')
            .map((w) => w.trim())
            .filter(Boolean);
        }
        if (opts.channel !== undefined) patch.targetChannelId = String(opts.channel) || undefined;
        if (opts.chat !== undefined) patch.targetChatId = String(opts.chat) || undefined;
        if (opts.chatType !== undefined) patch.targetChatType = opts.chatType;

        const updated = scheduler.updateQuotaAlertConfig(botId, patch);
        console.log(formatQuotaAlertConfigMarkdown(updated));
      } finally {
        sessionStore.closeAll();
      }
    });

  quotaCmd
    .command('check <botId>')
    .description('Run a quota alert check now (prefers running gateway for live IM delivery)')
    .option('--force', 'Bypass deduplication state for this check', false)
    .action(async (botId: string, opts) => {
      const cfg = loadGlobalConfig(homeOf());
      if (cfg.controlPlane.enabled) {
        try {
          const resp = await fetch(
            `http://${cfg.controlPlane.host}:${cfg.controlPlane.port}/api/v1/bots/${encodeURIComponent(botId)}/quota-alert/check`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${cfg.controlPlane.token}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ force: Boolean(opts.force) }),
            },
          );
          if (resp.ok) {
            const data = await resp.json();
            console.log(JSON.stringify(data, null, 2));
            return;
          }
        } catch {
          // gateway offline: fall back to local check
        }
      }
      const sessionStore = new SessionStore(homeOf());
      try {
        const scheduler = new SchedulerService({
          customHome: homeOf(),
          sessionStore,
          channelManager: new ChannelManager(),
        });
        const outcome = await scheduler.checkQuotaAlertsForBot(botId, {
          force: Boolean(opts.force),
        });
        if (outcome.findings.length === 0) {
          console.log('No quota alerts triggered.');
        } else {
          console.log(formatQuotaAlertMarkdown(outcome.findings));
        }
      } finally {
        sessionStore.closeAll();
      }
    });

  const gatewayCmd = program.command('gateway').description('Manage gateway & interactive setup (hermes-style)');

  gatewayCmd
    .command('setup')
    .description('Interactive setup hub (create bots, bind Feishu QR, edit defaults, hot-reload)')
    .action(async () => {
      await runInteractiveSetupMenu(homeOf());
    });

  gatewayCmd
    .command('start')
    .description('Start the multi-bot IM gateway and local Control Plane API')
    .action(startGateway);

  gatewayCmd
    .command('reload [botId]')
    .description('Hot-reload bot channel bindings into the running gateway without restart')
    .action(async (botId?: string) => {
      const res = await triggerGatewayReload(botId, homeOf());
      console.log(res.message);
      if (!res.ok) process.exitCode = 1;
    });

  gatewayCmd
    .command('status')
    .description('Query running gateway status via local Control Plane API')
    .action(printStatus);

  program
    .command('start')
    .description('Start the multi-bot IM gateway and local Control Plane API')
    .action(startGateway);

  program
    .command('reload [botId]')
    .description('Hot-reload bot channel bindings into the running gateway without restart')
    .action(async (botId?: string) => {
      const res = await triggerGatewayReload(botId, homeOf());
      console.log(res.message);
      if (!res.ok) process.exitCode = 1;
    });

  program
    .command('status')
    .description('Query running gateway status via local Control Plane API')
    .action(printStatus);

  program
    .command('doctor')
    .description('Run environment, credentials, permissions, bot, and gateway health diagnostics')
    .option('--json', 'Output structured JSON report', false)
    .action(async (opts) => {
      const report = await runDoctorChecks({ customHome: homeOf() });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      if (!report.ok) {
        process.exitCode = 1;
      }
    });

  const skillsCmd = program.command('skills').description('Inspect skill telemetry and run read-only audits');

  skillsCmd
    .command('audit <botId>')
    .description('Run read-only health audit on a bot’s local and mounted skills')
    .option('--json', 'Output JSON report', false)
    .action((botId: string, opts) => {
      const store = BotSqliteStore.forBot(botId, homeOf());
      try {
        const report = auditBotSkills(botId, store, { customHome: homeOf() });
        if (opts.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatSkillAuditMarkdown(report));
        }
        if (report.summary.errors > 0) {
          process.exitCode = 1;
        }
      } finally {
        store.close();
      }
    });

  skillsCmd
    .command('stats <botId>')
    .description('Show skill usage telemetry for a bot')
    .action((botId: string) => {
      const store = BotSqliteStore.forBot(botId, homeOf());
      try {
        const stats = store.listSkillUsage();
        if (stats.length === 0) {
          console.log('No skill usage recorded yet.');
          return;
        }
        for (const s of stats) {
          console.log(`${s.skillName} | calls=${s.callCount} | lastUsed=${new Date(s.lastUsedAt).toISOString()}`);
        }
      } finally {
        store.close();
      }
    });

  const serviceCmd = program
    .command('service')
    .description('Install and manage background systemd (Linux) or launchd (macOS) service');

  serviceCmd
    .command('install')
    .description('Install and enable background service for the gateway')
    .action(() => {
      const res = installBackgroundService(homeOf());
      console.log(res.message);
    });

  serviceCmd
    .command('uninstall')
    .description('Stop and remove the background service')
    .action(() => {
      console.log(uninstallBackgroundService());
    });

  serviceCmd
    .command('start')
    .description('Start the background service')
    .action(() => controlBackgroundService('start', { customHome: homeOf() }));

  serviceCmd
    .command('stop')
    .description('Stop the background service')
    .action(() => controlBackgroundService('stop', { customHome: homeOf() }));

  serviceCmd
    .command('restart')
    .description('Restart the background service')
    .action(() => controlBackgroundService('restart', { customHome: homeOf() }));

  serviceCmd
    .command('status')
    .description('Show background service status')
    .action(() => controlBackgroundService('status', { customHome: homeOf() }));

  serviceCmd
    .command('logs')
    .description('Show recent background service logs')
    .option('-n, --lines <n>', 'Number of lines to display', '60')
    .option('-f, --follow', 'Follow log output', false)
    .action((opts) =>
      controlBackgroundService('logs', {
        lines: Number(opts.lines) || 60,
        follow: Boolean(opts.follow),
        customHome: homeOf(),
      }),
    );

  return program;
}
