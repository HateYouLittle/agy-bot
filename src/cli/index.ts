import { Command } from 'commander';
import { BotRegistry } from '../bots/bot-registry.js';
import { GitVersioner } from '../bots/git-versioner.js';
import { SharedPoolManager } from '../bots/shared-pool.js';
import { detectAgyBinary, getBotPaths, getHomePaths } from '../config/paths.js';
import { initHomeStorage, loadGlobalConfig } from '../config/store.js';
import { EvolutionEngine } from '../evolution/evolution-engine.js';
import { ProposalManager } from '../evolution/proposal-manager.js';
import { AgyBotGateway } from '../gateway/daemon.js';
import { BotSqliteStore } from '../memory/sqlite-store.js';
import { ChannelManager } from '../semantic/channel-adapter.js';
import { SessionStore } from '../semantic/session-store.js';
import { runBotOnboardWizard, triggerGatewayReload } from './onboard.js';
import { runInteractiveSetupMenu } from './setup-menu.js';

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
        channels: bot.channels.map((c) => ({
          ...c,
          appSecret: c.appSecret.startsWith('env:') ? c.appSecret : '***REDACTED***',
        })),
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
    .command('qr <botId>')
    .description('Create and bind a new Feishu app to an existing bot via QR code scan')
    .action(async (botId: string) => {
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

  return program;
}
